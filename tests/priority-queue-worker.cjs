'use strict';
// Run actual worker loop with local stub queue and DDS dispatchers. No HTTP, Redis or DDS calls.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const s=fs.readFileSync(require('node:path').join(__dirname,'../scripts/process-priority-deals-sharded.js'),'utf8');
const parse=s.slice(s.indexOf('function parseTaskToken('),s.indexOf('async function acquireClaim('));
const loop=s.slice(s.indexOf('async function workerLoop('),s.indexOf('async function mainThread('));
const run=new Function('nextRows','calls','max',
  `let PRIORITY_MAX_TASKS_PER_WORKER=max,EMPTY_RETRIES=2,EMPTY_RETRY_MS=0;
   const parentPort={postMessage:m=>calls.push(m)};
   const sleep=async()=>{};
   const popOrFanout=async()=>nextRows.shift()||null;
   const processDdTask=async(jobKey)=>calls.push({type:'dd',jobKey});
   const processSampleTask=async(jobKey,index)=>calls.push({type:'sample',jobKey,index});`
   +parse+loop+'\nreturn workerLoop("fixture");');
(async()=>{
 const calls=[],rows=[['fanout','job',73],['skip','duplicate'],['task','job::dd'],['task','job::sample:0'],['task','job::malformed'],['task','job::sample:71']];
 assert.equal(await run(rows,calls,6),6);
 assert.deepEqual(calls.map(x=>x.type),['fanout','dd','sample','sample']);
 assert.equal(calls[0].count,73);assert.deepEqual(calls.filter(x=>x.type==='sample').map(x=>x.index),[0,71]);assert.equal(rows.length,0);
 const bounded=[['task','job::invalid'],['task','job::invalid'],['task','job::dd']];const ignored=[];
 assert.equal(await run(bounded,ignored,2),2);assert.equal(bounded.length,1);assert.deepEqual(ignored,[]);
 const empty=[];assert.equal(await run([],empty,2),0);
 console.log('Priority queue worker gate PASS: exact routing and bounded invalid tasks');
})().catch(err=>{console.error(err);process.exitCode=1;});
