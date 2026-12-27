#!/usr/bin/env python3
# Actual Lua 5.4 scripts with deterministic Redis-command and cjson fixture shim.
# No Redis server, no network, no production or billing calls.
import ctypes as C, ctypes.util, pathlib, re
# Baseline loop is the exact API-gen bf0b2a25 / blob 79e6bfbb V3 logic.
# Keep matcher prologue shared so this regression focuses on queue/command semantics.
root=pathlib.Path(__file__).resolve().parents[1]
new=re.search(r'const TAKE_LUA = `\n([\s\S]*?)\n`;', (root/'api/deal-pool.js').read_text()).group(1)
old=new[:new.index('-- Redis charges each redis.call inside EVAL.')]+r'''
for i = 1, scanLimit do
  if #acceptedIds >= wanted then break end
  local id = redis.call('LPOP', readyKey)
  if not id then break end
  local raw = redis.call('HGET', dataKey, id)
  if raw then
    local ok, rec = pcall(cjson.decode, raw)
    if ok and matches(rec) then
      table.insert(acceptedIds, id)
      table.insert(acceptedRaw, raw)
    else
      redis.call('RPUSH', readyKey, id)
    end
  end
end

if #acceptedIds < wanted then
  for _, id in ipairs(acceptedIds) do redis.call('RPUSH', readyKey, id) end
  return {}
end
for _, id in ipairs(acceptedIds) do redis.call('HDEL', dataKey, id) end
return acceptedRaw
'''
program=r'''
unpack=table.unpack
local OLD=assert(load([====[__OLD__]====], 'original'))
local NEW=assert(load([====[__NEW__]====], 'candidate'))
local function copy(t) local o={} for k,v in pairs(t) do o[k]=v end return o end
local function eq(a,b) for k,v in pairs(a)do if b[k]~=v then return false end end for k,v in pairs(b)do if a[k]~=v then return false end end return true end
local function run(fn,fixture,wanted,cap,seatAssignment,constraints)
  local q,data=copy(fixture.queue),copy(fixture.data)
  local count,maxRead=1,0 -- outer EVAL billable as well
  KEYS={'data','ready'};ARGV={tostring(wanted),tostring(cap),'SEATS','CONSTRAINTS'}
  cjson={decode=function(s) if s=='SEATS' then return seatAssignment end if s=='CONSTRAINTS' then return constraints end local r=fixture.records[s];if not r then error('invalid json') end return r end}
  redis={call=function(cmd,key,...)
    count=count+1;local a={...}
    if cmd=='LLEN' then return #q
    elseif cmd=='LPOP' then if #q==0 then return false end return table.remove(q,1)
    elseif cmd=='HGET' then return data[a[1]] or false
    elseif cmd=='HMGET' then local x={} maxRead=math.max(maxRead,#a) for i,k in ipairs(a)do x[i]=data[k] or false end return x
    elseif cmd=='RPUSH' then for i,k in ipairs(a)do q[#q+1]=k end return #q
    elseif cmd=='LRANGE' then local x={} for i=a[1]+1,math.min(a[2]+1,#q)do x[#x+1]=q[i] end return x
    elseif cmd=='LTRIM' then local x={} for i=a[1]+1,#q do x[#x+1]=q[i] end q=x return 'OK'
    elseif cmd=='HDEL' then local n=0 for i,k in ipairs(a)do if data[k]then data[k]=nil;n=n+1 end end return n
    else error('unimplemented Redis command '..cmd) end
  end}
  local result=fn();return result,q,data,count,maxRead
end
local function mk(n,fn)
 local f={queue={},data={},records={}}
 for i=1,n do local id='id'..i;local raw='raw'..i;local val=fn(i);f.queue[i]=id;if val~='missing' then f.data[id]=raw end;if val~='bad' and val~='missing' then f.records[raw]={meta={hcp={N=val,E=val+1,S=val+2,W=val+3},lengths={N={S=val%5},E={H=val%6}},lineHcp={NS=val*2+2,EW=val*2+4}}} end end
 return f
end
local cases=0
local function check(f,wanted,cap,seats,cons,label,measure)
 local a,q1,d1,c1,m1=run(OLD,f,wanted,cap,seats,cons)
 local b,q2,d2,c2,m2=run(NEW,f,wanted,cap,seats,cons)
 assert(eq(a,b),'result mismatch '..label);assert(eq(q1,q2),'queue mismatch '..label);assert(eq(d1,d2),'data mismatch '..label);assert(m2<=16,'unbounded bulk read')
 cases=cases+1;if measure then print(label..' old='..c1..' new='..c2..' accepted='..#a..' maxHMGET='..m2) end
 return c1,c2
end
for _,n in ipairs({1,2,4,8,20,40})do local f=mk(2000,function()return 12 end);local a,b=check(f,n,math.min(4000,math.max(120,n*80)),{}, {},'ordinary-'..n,true);assert(b<=a,'ordinary cost increased') end
for miss=0,3 do local f=mk(120,function(i)return i<=miss and 0 or 12 end);local a,b=check(f,1,120,{}, {seats={N={hcpMin=12}}},'single-first-match-after-'..miss,true);assert(a==b) end
check(mk(3200,function()return 0 end),40,3200,{}, {seats={N={hcpMin=12}}},'impossible-3200',true)
check(mk(2000,function()return 0 end),40,3200,{}, {seats={N={hcpMin=12}}},'impossible-stock-2000',true)
check(mk(120,function()return 0 end),1,120,{}, {seats={N={hcpMin=12}}},'impossible-single-120',true)
check(mk(2000,function(i)return i%100==0 and 12 or 0 end),40,3200,{}, {seats={N={hcpMin=12}}},'partial-20-of-40',true)
math.randomseed(20261227)
for i=1,1000 do local n=math.random(0,200);local wanted=math.random(1,40);local f=mk(n,function(j)local r=math.random(0,22);if r==0 then return'missing' elseif r==1 then return'bad' else return r end end);if n>1 and i%7==0 then f.queue[n]=f.queue[1] end;local c={seats={N={hcpMin=math.random(0,16),hcpMax=math.random(16,24),suit='S',suitMinLength=math.random(0,4)}},lines={NS={hcpMin=math.random(0,30)}}};local seats={N=i%2==0,S=i%3==0,E=i%4==0,W=i%5==0};check(f,wanted,math.random(1,240),seats,c,'random-'..i,false) end
print('PASS '..cases..' exact result, queue order and hash-state comparisons; actual Lua scripts, deterministic command-count shim.')
'''.replace('__OLD__',old).replace('__NEW__',new)
lua_lib=ctypes.util.find_library('lua5.4') or ctypes.util.find_library('lua5.3')
if not lua_lib: raise SystemExit('Install the local Lua 5.4 or 5.3 runtime library to run this offline regression.')
lib=C.CDLL(lua_lib);lib.luaL_newstate.restype=C.c_void_p
lib.luaL_openlibs.argtypes=[C.c_void_p];lib.luaL_loadstring.argtypes=[C.c_void_p,C.c_char_p];lib.luaL_loadstring.restype=C.c_int
lib.lua_pcallk.argtypes=[C.c_void_p,C.c_int,C.c_int,C.c_int,C.c_longlong,C.c_void_p];lib.lua_pcallk.restype=C.c_int
lib.lua_tolstring.argtypes=[C.c_void_p,C.c_int,C.POINTER(C.c_size_t)];lib.lua_tolstring.restype=C.c_char_p;lib.lua_close.argtypes=[C.c_void_p]
L=lib.luaL_newstate();lib.luaL_openlibs(L)
status=lib.luaL_loadstring(L,program.encode()) or lib.lua_pcallk(L,0,0,0,0,None)
if status: raise RuntimeError(lib.lua_tolstring(L,-1,None).decode())
lib.lua_close(L)
