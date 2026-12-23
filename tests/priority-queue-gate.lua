-- Actual production Redis Lua, with a deterministic in-memory Redis/CJSON fixture.
-- Run from repository root with Lua 5.1+/tests/run-priority-queue-lua.py.
unpack = unpack or table.unpack
local function read(path)
  local f=assert(io.open(path,'r'));local s=f:read('*a');f:close();return s
end
local function script(path, name)
  return assert(read(path):match('const '..name..' = `(.-)`;'), 'script absent '..name)
end
local loader=loadstring or load
local legacy=assert(loader(script('scripts/process-priority-deals.js','CLAIM_LUA')))
local pop=assert(loader(script('scripts/process-priority-deals-sharded.js','POP_OR_FANOUT_LUA')))
local patch=assert(loader(script('scripts/process-priority-deals-sharded.js','PATCH_JOB_LUA')))
local prefix='bridge-deal-pool:v3:priority:job:'
local job=prefix..string.rep('a',64)
local bad=prefix..string.rep('b',64)
local queue,records,serialized,serial,failEncode
local function clone(x)
  if type(x)~='table' then return x end
  local t={};for k,v in pairs(x) do t[k]=clone(v) end;return t
end
local function reset(tokens, data)
  queue=clone(tokens);records=clone(data);serialized={};serial=0;failEncode=false
end
cjson={
 decode=function(value)if not serialized[value] then error('bad json fixture')end;return clone(serialized[value])end,
 encode=function(obj)if failEncode then error('fixture encode failure')end;serial=serial+1;local key='json:'..serial;serialized[key]=clone(obj);return key end
}
redis={call=function(cmd,k,...)
 local args={...}
 if cmd=='LINDEX' then return queue[tonumber(args[1])+1] end
 if cmd=='LLEN' then return #queue end
 if cmd=='LPOP' then return table.remove(queue,1) end
 if cmd=='RPUSH' then for _,v in ipairs(args) do queue[#queue+1]=v end;return #queue end
 if cmd=='GET' then if records[k] then serial=serial+1;local id='json:'..serial;serialized[id]=clone(records[k]);return id end;return nil end
 if cmd=='SET' then records[k]=serialized[args[1]] and clone(serialized[args[1]]) or args[1];return 'OK' end
 error('unexpected Redis operation '..cmd)
end}
local hands={
 N={S='AK53',H='K874',D='J974',C='3'},
 E={S='Q8',H='T965',D='QT6',C='QT86'},
 S={S='92',H='AQJ',D='AK3',C='KJ975'},
 W={S='JT764',H='32',D='852',C='A42'}
}
local function rec(status,n) return {status=status,statisticalSeedId='seed',hands=clone(hands),sampleCount=n or 0,updatedAtMs=1} end
local function nextToken() KEYS={'queue'};ARGV={'worker','700001','now','21600','72'};return pop() end
local function apply(what) KEYS={job};ARGV={cjson.encode(what),'800000','later','21600'};return patch() end
-- Old drain must never consume the sharded tokens.
reset({job..'::dd',job..'::sample:0',job},{[job]=rec('queued')})
KEYS={'queue'};ARGV={'700001','now','legacy','21600'}
local l=legacy();assert(l[1]==job and #queue==2 and queue[1]==job..'::dd' and queue[2]==job..'::sample:0')
-- A fully sharded-only queue is unchanged and the legacy fallback exits.
KEYS={'queue'};ARGV={'700001','now','legacy','21600'};assert(legacy()==nil and #queue==2)
-- Atomically replace one descriptor with all 73 tasks, retaining progress.
reset({job,job,job..'::dd'},{[job]=rec('queued',24),[job..':sharded:fanout']='old'})
records[job].ddTable={saved='exact'}
local result=nextToken()
assert(result[1]=='fanout' and result[2]==job and result[3]==73)
assert(#queue==75 and queue[1]==job and queue[2]==job..'::dd' and queue[3]==job..'::dd' and queue[#queue]==job..'::sample:71')
assert(records[job].status=='processing' and records[job].sampleCount==24 and records[job].ddTable.saved=='exact')
assert(records[job..':sharded:fanout']=='worker')
-- A duplicate raw descriptor cannot fanout again; old sample tokens survive.
assert(nextToken()[1]=='skip' and #queue==74)
assert(nextToken()[1]=='task' and #queue==73)
-- Redis executes the transaction even if its HTTP response is lost.
reset({job},{[job]=rec('queued')});nextToken();assert(#queue==73 and records[job].status=='processing')
-- All preparation precedes queue removal; malformed data cannot strand a queued job.
reset({job},{[job]=rec('queued')});failEncode=true
local ok=pcall(nextToken);assert(not ok and #queue==1 and records[job].status=='queued');failEncode=false
assert(nextToken()[1]=='fanout' and #queue==73)
reset({bad},{[bad]=rec('queued')});records[bad].hands.N.S='AAAA';assert(nextToken()[1]=='skip' and #queue==0 and records[bad].status=='error')
reset({job},{[job]=rec('done',72)});assert(nextToken()[1]=='skip' and #queue==0)
reset({'unknown-key'},{['unknown-key']=rec('queued')});assert(nextToken()[1]=='skip' and records['unknown-key'].status=='queued')
-- Checkpoint races and later DD publication must never regress progress.
reset({}, {[job]=rec('processing',0)})
apply({sampleCount=72,precomputedStatV1={sampleCount=72},status='done',precomputeMs=100})
apply({sampleCount=24,precomputedStatV1={sampleCount=24},status='processing',precomputeMs=10})
assert(records[job].sampleCount==72 and records[job].precomputedStatV1.sampleCount==72 and records[job].status=='done' and records[job].precomputeMs==100)
apply({status='processing',ddTable={saved='exact'}})
assert(records[job].status=='done' and records[job].ddTable.saved=='exact')
reset({}, {[job]=rec('queued',24)})
apply({status='processing',sampleCount=48,precomputedStatV1={sampleCount=48}})
assert(records[job].status=='queued' and records[job].sampleCount==48)
apply({status='done',sampleCount=72,precomputedStatV1={sampleCount=72}})
assert(records[job].status=='done' and records[job].sampleCount==72)
print('Priority queue gate PASS: legacy preservation, atomic fanout/retry, duplicate protection, invalid record, monotonic checkpoints')
