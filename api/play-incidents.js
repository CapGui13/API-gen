// Anonymous incident counters, fixed vocabulary, no free text or user identifiers.
const KINDS=['peerjs','signaling','webrtc','turn','pusher','save','cloud','loading','javascript','timer-gap','interrupted'];
const REASONS=['timeout','error','http-error','unavailable','interrupted','fallback'];
const valid=(s,list)=>typeof s==='string'&&list.includes(s);
const LUA=[
'if #KEYS == 3 and redis.call("EXISTS",KEYS[3]) == 1 then return 2 end',
'local n=tonumber(redis.call("GET",KEYS[1]) or "0")',
'local total=0; for i=2,#ARGV,2 do total=total+tonumber(ARGV[i]) end',
'if n+total>2000 then return 0 end',
'redis.call("INCRBY",KEYS[1],total); redis.call("EXPIRE",KEYS[1],7200)',
'for i=1,#ARGV,2 do redis.call("HINCRBY",KEYS[2],ARGV[i],ARGV[i+1]) end',
'redis.call("EXPIRE",KEYS[2],2678400)',
'if #KEYS == 3 then redis.call("SET",KEYS[3],"1","EX",172800) end',
'return 1'
].join('\n');
async function redis(cmd){
    const r=await fetch(process.env.UPSTASH_REDIS_REST_URL,{method:'POST',headers:{Authorization:'Bearer '+process.env.UPSTASH_REDIS_REST_TOKEN,'Content-Type':'application/json'},body:JSON.stringify(cmd),signal:AbortSignal.timeout(6000)});
    const d=await r.json();if(!r.ok||d.error)throw Error('redis unavailable');return d.result;
}
module.exports=async function(req,res){
    const origin=req.headers.origin;
    res.setHeader('Cache-Control','no-store');res.setHeader('X-Robots-Tag','noindex, nofollow');res.setHeader('Vary','Origin');
    if(origin&&origin!=='https://capgui13.github.io')return res.status(403).json({error:'origin'});
    if(origin)res.setHeader('Access-Control-Allow-Origin',origin);
    res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers','Content-Type');
    if(req.method==='OPTIONS')return res.status(204).end();
    const hour=Math.floor(Date.now()/3600000),day=Math.floor(hour/24);
    try{
        if(req.method==='POST'){
            let b=req.body;
            if(typeof b==='string'){if(b.length>4000)return res.status(413).json({error:'size'});try{b=JSON.parse(b)}catch{return res.status(400).json({error:'body'})}}
            // New clients retry the same random batch token; legacy arrays remain accepted.
            let batchId=req.query?.batch??null;
            if(batchId!==null&&(typeof batchId!=='string'||!/^[a-f0-9]{32}$/.test(batchId)))return res.status(400).json({error:'batch'});
            if(b && !Array.isArray(b) && typeof b==='object'){
                if(Object.keys(b).sort().join(',')!=='events,id'||typeof b.id!=='string'||!/^[a-f0-9]{32}$/.test(b.id))return res.status(400).json({error:'batch'});
                if(batchId!==null&&batchId!==b.id)return res.status(400).json({error:'batch'});
                batchId=b.id;b=b.events;
            }
            if(!Array.isArray(b)||!b.length||b.length>20)return res.status(400).json({error:'body'});
            if(b.some(e=>!e||Object.keys(e).sort().join(',')!=='kind,reason'||!valid(e.kind,KINDS)||!valid(e.reason,REASONS)))return res.status(400).json({error:'event'});
            const counts=new Map();for(const e of b){const f=hour+':'+e.kind+':'+e.reason;counts.set(f,(counts.get(f)||0)+1)}
            const keys=['play-incidents:limit:'+hour,'play-incidents:day:'+day];if(batchId)keys.push('play-incidents:batch:'+batchId);
            const ok=await redis(['EVAL',LUA,String(keys.length),...keys,...[...counts].flatMap(([k,v])=>[k,String(v)])]);
            return res.status(ok?200:429).json({ok:!!ok,duplicate:ok===2});
        }
        if(req.method!=='GET')return res.status(405).json({error:'method'});
        const days=Number(req.query.days||7);if(![1,7,30].includes(days))return res.status(400).json({error:'days'});
        const rows=[];
        const dates=Array.from({length:days+1},(_,i)=>day-i);
        const r=await fetch(process.env.UPSTASH_REDIS_REST_URL.replace(/\/$/,'')+'/pipeline',{method:'POST',headers:{Authorization:'Bearer '+process.env.UPSTASH_REDIS_REST_TOKEN,'Content-Type':'application/json'},body:JSON.stringify(dates.map(d=>['HGETALL','play-incidents:day:'+d])),signal:AbortSignal.timeout(8000)});
        const d=await r.json();if(!r.ok||!Array.isArray(d)||d.some(x=>x.error))throw Error('redis unavailable');
        for(const v of d){const a=v.result||[];for(let j=0;j<a.length;j+=2){
            const [h,kind,reason]=String(a[j]).split(':');const count=Number(a[j+1]),n=Number(h);
            if(Number.isSafeInteger(n)&&n<=hour&&n>hour-days*24&&valid(kind,KINDS)&&valid(reason,REASONS)&&count>0)rows.push({hour:n*3600000,kind,reason,count});
        }}
        rows.sort((a,b)=>b.hour-a.hour);
        return res.status(200).json({rows,days});
    }catch{return res.status(503).json({error:'unavailable'})}
};
