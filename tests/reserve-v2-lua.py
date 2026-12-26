from pathlib import Path
import re, subprocess, sys
source = (Path(__file__).parent.parent/'api/reserve-code.js').read_text()
scripts = dict(re.findall(r"const (RATE_AND_RESERVE_LUA|ROOM_CODE_RESERVE_LUA) = `([\s\S]*?)`;",source))
assert len(scripts)==2
harness = '''
local db, ttl, writes = {}, {}, 0
redis = {}
redis.call = function(op,k,...)
  local a={...}
  if op=='GET' then return db[k] or false end
  if op=='EXISTS' then return db[k] and 1 or 0 end
  if op=='INCR' then db[k]=(db[k] or 0)+1; return db[k] end
  if op=='EXPIRE' then ttl[k]=tonumber(a[1]); return 1 end
  if op=='SET' then db[k]=a[1]; ttl[k]=tonumber(a[3]); writes=writes+1; return 'OK' end
  error(op)
end
local function run(lua,keys,args) KEYS=keys;ARGV=args; return lua() end
local function keys(code, token)
 local k={'client','global','session:'..code,'reserve:'..code,'access:'..code,'write:'..code,'host:'..code}
 if token then k[#k+1]=token end
 return k
end
local function args(code)
 return {'60','20','300','read-'..code,'write-'..code,'120','json-'..code}
end
'''
for key,script in scripts.items():
    harness+=f"local {key}=assert(load([====[{script}]====]))\n"
harness+='''
local rate = RATE_AND_RESERVE_LUA
local retry = ROOM_CODE_RESERVE_LUA
-- Original v1: no request key, exactly same writes/rate.
local r=run(rate,keys('0001'),args('0001'))
assert(r[1]==1 and db['client']==1 and db['global']==1 and writes==2)
-- V2 first only and replay, different candidate proposed by caller must never allocate.
r=run(rate,keys('1001','reqA'),args('1001'))
assert(r[1]==1 and ttl['reqA']==120 and db['reqA']=='json-1001')
local count=db.client; local w=writes
r=run(rate,keys('2001','reqA'),args('2001'))
assert(r[1]==2 and r[2]=='json-1001' and db.client==count and writes==w and not db['reserve:2001'])
-- Another requester remains independent; occupied code fallback can't overwrite.
db['session:3001']='occupied'
r=run(rate,keys('3001','reqB'),args('3001'))
assert(r[1]==0 and not db.reqB)
local k={'session:3002','reserve:3002','access:3002','write:3002','host:3002','reqB'}
r=run(retry,k,{'read-3002','write-3002','120','json-3002'})
assert(r==1 and db.reqB=='json-3002')
w=writes
r=run(retry,{'session:3003','reserve:3003','access:3003','write:3003','host:3003','reqB'},{'read-3003','write-3003','120','json-3003'})
assert(r[1]==2 and r[2]=='json-3002' and writes==w)
-- Race after collision: earlier response resolved by other retry, loop returns it.
r=run(rate,keys('3004','reqB'),args('3004'))
assert(r[1]==2 and not db['reserve:3004'])
-- Rate limit preserved; existing reply accepted even when rate limit reached.
db.client=20
r=run(rate,keys('4001','reqC'),args('4001'))
assert(r[1]==-1 and not db.reqC)
r=run(rate,keys('4001','reqB'),args('4001'))
assert(r[1]==2 and r[2]=='json-3002')
-- Global limit preserved.
db.client=0;db.global=300
r=run(rate,keys('4002','reqD'),args('4002'))
assert(r[1]==-2 and not db.reqD)
print('Reserve v2 Lua: legacy parity, replay, collision race, TTL, rate limits OK')
'''
subprocess.run([sys.executable,str(Path(__file__).with_name('run-priority-queue-lua.py'))],input=harness.encode(),check=True)
