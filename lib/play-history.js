// PLAY: minimal statistics only; never archive hands, messages, credentials or auction text.
const ARCHIVE_TTL = 365 * 86400;
const INDEX = 'bridge-play-history:index';
const BOOTSTRAP = 'bridge-play-history:bootstrap-v1';
const LOCK = 'bridge-play-history:bootstrap-lock-v1';
const ARCHIVE_LUA = [
'local function archivePlaySnapshot(code, raw, reset, historical, knownPointer)',
'  local snapshot = cjson.decode(raw)',
'  local state = snapshot.state',
'  local at = tonumber(snapshot.updatedAt)',
'  if type(state) ~= "table" or type(state.deals) ~= "table" or not at then return 0 end',
'  local pointer = "bridge-play-history:pointer:" .. code',
'  local id = knownPointer or redis.call("GET", pointer)',
'  if reset or not id then id = code .. ":" .. tostring(at) .. ":" .. tostring(snapshot.version) end',
'  local key = "bridge-play-history:room:" .. id',
'  local old = redis.call("GET", key)',
'  local record = old and cjson.decode(old) or { id=id, code=code, historical=historical, firstSavedAt=historical and cjson.null or at, observedAt=at, names={}, humanNamesSeen={}, startedSeen={}, finishedSeen={}, days={}, durationMs=0, durationSegments=0 }',
'  if old and tonumber(record.lastSavedAt or 0) > at then return 0 end',
'  local people = {}',
'  local currentNames = {}',
'  for _, p in ipairs(state.participants or {}) do',
'    if type(p) == "table" and type(p.id) == "string" and type(p.name) == "string" and #p.name > 0 then',
'      people[p.id] = p.name:sub(1,160)',
'      currentNames[p.name:sub(1,160)] = true',
'      record.names[p.name:sub(1,160)] = true',
'    end',
'  end',
'  local humanNames = {}',
'  record.humanNamesSeen = record.humanNamesSeen or {}',
'  for _, seat in ipairs({"N","E","S","W"}) do',
'    local name = people[(state.seatAssignment or {})[seat]]',
'    if name then humanNames[name] = true; record.humanNamesSeen[name] = true end',
'  end',
'  local loaded, started, completed, calls, newStarted, newFinished = 0,0,0,0,0,0',
'  local sig = {}',
'  for i, d in ipairs(state.deals) do',
'    if type(d) == "table" then',
'      loaded = loaded + 1',
'      local h = type(d.auctionHistory) == "table" and d.auctionHistory or {}',
'      calls = calls + #h',
'      local board = tostring(i)',
'      if #h > 0 then',
'        started = started + 1',
'        if not record.startedSeen[board] then record.startedSeen[board] = true; newStarted = newStarted + 1 end',
'      end',
'      local function callAt(i) return type(h[i]) == "table" and tostring(h[i].call):upper() or "" end',
'      local ended = false',
'      if #h >= 4 and callAt(#h) == "PASS" and callAt(#h-1) == "PASS" and callAt(#h-2) == "PASS" then',
'        ended = callAt(#h-3) == "PASS"',
'        if not ended then for j=1,#h do if callAt(j):match("^[1-7][CDHS]$") or callAt(j):match("^[1-7]NT$") then ended=true; break end end end',
'      end',
'      if ended then',
'        completed = completed + 1',
'        if not record.finishedSeen[board] then record.finishedSeen[board] = true; newFinished = newFinished + 1 end',
'      end',
'      local seq = {}',
'      for _, entry in ipairs(h) do',
'        if type(entry) == "table" then seq[#seq+1] = tostring(entry.seat) .. ":" .. tostring(entry.call) end',
'      end',
'      sig[#sig+1] = board .. "=" .. table.concat(seq,",")',
'    end',
'  end',
'  local digest = redis.sha1hex(table.concat(sig,";"))',
'  local change = old and record.signature ~= digest',
'  if change or (not old and not historical and started > 0) then',
'    local day = tostring(math.floor(at/86400000))',
'    local row = record.days[day] or {started=0,finished=0,events=0}',
'    row.started = row.started + newStarted; row.finished = row.finished + newFinished; row.events = row.events + 1',
'    record.days[day] = row',
'    if type(record.lastActivityAt) == "number" then',
'      local gap = at - record.lastActivityAt',
'      if gap > 0 and gap <= 900000 then record.durationMs = record.durationMs + gap; record.durationSegments = record.durationSegments + 1 end',
'    end',
'    record.lastActivityAt = at',
'  end',
'  for day, _ in pairs(record.days) do if tonumber(day) < math.floor(at/86400000)-365 then record.days[day] = nil end end',
'  record.signature = digest; record.lastSavedAt = at; record.version = snapshot.version',
'  record.loaded = loaded; record.started = started; record.completed = completed; record.calls = calls',
'  record.mode = state.deferredRoomMode and "deferred" or "live"',
'  record.currentNames = currentNames; record.humanNames = humanNames',
'  record.everStarted = 0; for _,_ in pairs(record.startedSeen) do record.everStarted = record.everStarted+1 end',
'  record.everCompleted = 0; for _,_ in pairs(record.finishedSeen) do record.everCompleted = record.everCompleted+1 end',
'  redis.call("SET",key,cjson.encode(record),"EX",31536000)',
'  redis.call("SET",pointer,id,"EX",31536000)',
'  redis.call("ZADD","bridge-play-history:index",at,id)',
'  return 1',
'end'
].join('\n');

const IMPORT_LUA = ARCHIVE_LUA + '\n' + [
'local raw = redis.call("GET",KEYS[1])',
'if not raw then return 0 end',
'return archivePlaySnapshot(ARGV[1],raw,false,true)'
].join('\n');

async function redis(command) {
    const response = await fetch(process.env.UPSTASH_REDIS_REST_URL, {
        method:'POST', headers:{Authorization:'Bearer '+process.env.UPSTASH_REDIS_REST_TOKEN,'Content-Type':'application/json'},
        body:JSON.stringify(command), signal:AbortSignal.timeout(8000)
    });
    const data = await response.json();
    if (!response.ok || data.error) throw new Error('Redis history unavailable');
    return data.result;
}
async function pipeline(commands) {
    if (!commands.length) return [];
    const response = await fetch(process.env.UPSTASH_REDIS_REST_URL.replace(/\/$/,'')+'/pipeline', {
        method:'POST',headers:{Authorization:'Bearer '+process.env.UPSTASH_REDIS_REST_TOKEN,'Content-Type':'application/json'},
        body:JSON.stringify(commands),signal:AbortSignal.timeout(12000)
    });
    const data = await response.json();
    if (!response.ok || !Array.isArray(data) || data.some(x=>x.error)) throw new Error('Redis history pipeline unavailable');
    return data.map(x=>x.result);
}
// A page is an atomic snapshot of the index and its records. One HTTP
// round trip to Redis instead of up to four serial requests; no change
// to the retention policy or the public data projection.
const LIST_LUA = [
'redis.call("ZREMRANGEBYSCORE",KEYS[1],"-inf",ARGV[1])',
'local ids=redis.call("ZREVRANGE",KEYS[1],ARGV[2],ARGV[3])',
'local rows={}',
'for _,id in ipairs(ids) do rows[#rows+1]="bridge-play-history:room:"..id end',
'local values={}',
'if #rows>0 then values=redis.call("MGET",unpack(rows)) end',
'return {#ids,values,redis.call("GET",KEYS[2]) or ""}'
].join('\n');

async function bootstrap() {
    // Public, bounded one-time bootstrap: never returns room data or counts.
    const crypto = require('node:crypto');
    // Already completed imports need neither a lock nor any write.
    if (await redis(['GET',BOOTSTRAP]) === 'done') return {done:true};
    const token = crypto.randomUUID();
    const lock = await redis(['SET',LOCK,token,'NX','EX',45]);
    if (lock !== 'OK') return {done:false,busy:true};
    try {
        const old = await redis(['GET',BOOTSTRAP]);
        if (old === 'done') return {done:true};
        const cursor = old || '0';
        const [next, keys] = await redis(['SCAN',cursor,'MATCH','bridge-session:*','COUNT','50']);
        const commands = keys.filter(k=>/^bridge-session:[A-Z0-9]{3,12}$/.test(k))
            .map(k=>['EVAL',IMPORT_LUA,'1',k,k.slice('bridge-session:'.length)]);
        for (let i=0;i<commands.length;i+=20) await pipeline(commands.slice(i,i+20));
        await redis(['SET',BOOTSTRAP,String(next)==='0'?'done':String(next)]);
        return {done:String(next)==='0'};
    } finally {
        await redis(['EVAL','if redis.call("GET",KEYS[1]) == ARGV[1] then return redis.call("DEL",KEYS[1]) end return 0','1',LOCK,token]).catch(()=>{});
    }
}
function publicRecord(raw) {
    const r=JSON.parse(raw);
    const names=x=>Object.keys(x||{}).sort((a,b)=>a.localeCompare(b,'fr'));
    return {id:r.id,code:r.code,historical:!!r.historical,firstSavedAt:r.firstSavedAt??null,
        observedAt:r.observedAt,lastSavedAt:r.lastSavedAt,lastActivityAt:r.lastActivityAt??null,
        loaded:r.loaded,started:r.started,completed:r.completed,calls:r.calls,
        everStarted:r.everStarted,everCompleted:r.everCompleted,mode:r.mode,
        names:names(r.names),humanNames:names(r.humanNamesSeen||r.humanNames),durationMs:r.durationMs,durationSegments:r.durationSegments,
        days:r.days||{}};
}
async function listHistory(offset) {
    const cutoff = Date.now()-ARCHIVE_TTL*1000;
    const result=await redis(['EVAL',LIST_LUA,'2',INDEX,BOOTSTRAP,String(cutoff),String(offset),String(offset+99)]);
    if (!Array.isArray(result) || !Array.isArray(result[1]) || !Number.isSafeInteger(result[0]))
        throw new Error('Invalid history page');
    const [count,rows,bootstrapState]=result;
    return {rooms:rows.filter(Boolean).map(publicRecord),nextOffset:count===100?offset+100:null,
        bootstrapDone:bootstrapState==='done'};
}
module.exports={ARCHIVE_LUA,LIST_LUA,bootstrap,listHistory,publicRecord};
