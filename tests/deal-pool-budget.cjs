'use strict';
const assert=require('node:assert/strict');
Object.assign(process.env,{UPSTASH_REDIS_REST_URL:'https://fixture.invalid/redis',UPSTASH_REDIS_REST_TOKEN:'fixture',BRIDGE_GITHUB_ACTIONS_TOKEN:'fixture'});
const pool=require('../api/deal-pool.js');
let jobs=new Map(),length=0,costs=[],dispatch=0,lock=null,failDispatch=false,max=120,usage=new Map();
const A={N:{S:'AKQJT98765432',H:'',D:'',C:''},E:{S:'',H:'AKQJT98765432',D:'',C:''},S:{S:'',H:'',D:'AKQJT98765432',C:''},W:{S:'',H:'',D:'',C:'AKQJT98765432'}};
const B={...A,N:A.E,E:A.N};
function canon(h){return JSON.stringify(['N','E','S','W'].map(seat=>['S','H','D','C'].map(suit=>[...(h[seat][suit]||'')].sort().join(''))));}
global.fetch=async (url,opt)=>{
 const a=JSON.parse(opt.body);
 if(url==='https://fixture.invalid/redis'){
  let result;
  if(a[0]==='EVAL'&&a[3].includes('rate:v3:')){const cost=+a[8],key=a[3];costs.push(cost);usage.set(key,(usage.get(key)||0)+cost);result=usage.get(key)>max?-1:1;}
  else if(a[0]==='EVAL'&&a[3].endsWith('priority:queue')){
   const n=+a[2]-1,keys=a.slice(4,4+n),incoming=JSON.parse(a[4+n]),now=+a[5+n],cap=+a[8+n];
   const accepted=[],writes=[];let error;
   for(let i=0;i<n;i++){const k=keys[i],job=incoming[i],prev=jobs.get(k);
    if(prev&&canon(prev.hands)!==canon(job.hands)){error='seed-hands-conflict';break;}
    if(!prev){writes.push([k,job]);accepted.push({statisticalSeedId:job.statisticalSeedId,status:'queued'});}
    else if(prev.status==='processing'&&Number(prev.updatedAtMs)>0&&now-prev.updatedAtMs>600000){writes.push([k,{...prev,status:'queued'}]);accepted.push({statisticalSeedId:job.statisticalSeedId,status:'requeued'});}
    else accepted.push({statisticalSeedId:job.statisticalSeedId,status:prev.status});
   }
   if(!error&&writes.length&&length+writes.length>cap)error='priority-backlog-full';
   if(error)result=JSON.stringify({error});
   else{for(const [k,v] of writes){jobs.set(k,v);length++;}result=JSON.stringify({accepted});}
  }else if(a[0]==='SET'){result=lock?null:'OK';if(result)lock=a[2];}
  else if(a[0]==='EVAL'&&a[2]==='1'){result=Number(lock===a[4]);if(result)lock=null;}
  else if(a[0]==='MGET')result=a.slice(1).map(k=>jobs.has(k)?JSON.stringify(jobs.get(k)):null);
  else throw Error('unexpected command '+a[0]);
  return {ok:true,json:async()=>({result})};
 }
 assert(String(url).startsWith('https://api.github.com/repos/CapGui13/API-gen/actions/workflows/'));
 dispatch++;return {ok:!failDispatch,status:failDispatch?503:204};
};
const deal=(i,hands=A)=>({statisticalSeedId:'fixture-seed-'+i,hands});
async function req(deals,action='enqueue-precompute'){let status,body;const res={setHeader(){},status(n){status=n;return this;},json(x){body=x;return this;}};await pool({method:'POST',headers:{},body:{action,...(action==='enqueue-precompute'?{deals}:{ids:deals})}},res);return {status,body}}
(async()=>{
 const n=await req([deal(1)]);assert.equal(n.status,202);assert.equal(n.body.accepted[0].status,'queued');assert.equal(costs.at(-1),1);assert.equal(dispatch,1);
 const results=await Promise.all([req([deal(2)]),req([deal(2)])]);assert(results.every(x=>x.status===202));assert.equal(jobs.size,2);assert.equal(length,2);assert.equal(dispatch,1);
 const key=[...jobs.keys()][0];jobs.get(key).status='done';lock=null;const done=await req([deal(1)]);assert.equal(done.body.dispatch.reason,'no-pending-work');assert.equal(dispatch,1);
 const conflict=await req([deal(3),deal(1,B)]);assert.equal(conflict.status,409);assert.equal(jobs.size,2);assert.equal(length,2);assert.equal(dispatch,1); 
 const intra=await req([deal(3),deal(3,B)]);assert.equal(intra.status,409);assert.equal(jobs.size,2);assert.equal(dispatch,1);
 const invalid=await req([deal(3),{statisticalSeedId:'bad'}]);assert.equal(invalid.status,400);assert.equal(jobs.size,2);assert.equal(dispatch,1);
 const stale=[...jobs.keys()][1];jobs.get(stale).status='processing';jobs.get(stale).updatedAtMs=Date.now()-700000;
 const retry=await req([deal(2)]);assert.equal(retry.body.accepted[0].status,'requeued');assert.equal(dispatch,2);
 lock=null;length=7999;const full=await req([deal(4),deal(5)]);assert.equal(full.status,429);assert.equal(jobs.size,2);assert.equal(dispatch,2);assert.equal(length,7999);
 const cap=await Promise.all([req([deal(4)]),req([deal(5)])]);assert.deepEqual(cap.map(x=>x.status).sort(),[202,429]);assert.equal(length,8000);assert.equal(dispatch,3);
 const fullDuplicate=await req([deal(1)]);assert.equal(fullDuplicate.status,202);assert.equal(fullDuplicate.body.dispatch.reason,'no-pending-work');
 length=0;usage.clear();lock=null;const batch=Array.from({length:40},(_,i)=>deal(100+i));for(let i=0;i<3;i++){const x=await req(batch);assert.equal(x.status,202);assert.equal(x.body.accepted.length,40);assert.equal(costs.at(-1),40);}assert.equal((await req(batch)).status,429);
 for(let i=0;i<34;i++){const poll=await req(batch.map(d=>d.statisticalSeedId),'precompute-status');assert.equal(poll.status,200);assert.equal(costs.at(-1),1);}
 usage.clear();lock=null;failDispatch=true;const bad=await req([deal(201)]);assert.equal(bad.status,202);assert.equal(bad.body.dispatch.dispatched,false);assert.equal(lock,null);failDispatch=false;
 const recover=await req([deal(201)]);assert.equal(recover.body.dispatch.dispatched,true);
 console.log('PASS weighted quota, no done dispatch, mixed/intra conflict atomic, invalid batch atomic, stale recovery, mixed backlog atomic/concurrent, failed dispatch recovery, 40 board batch and 34 polls after quota exhausted');
})().catch(e=>{console.error(e);process.exitCode=1;});
