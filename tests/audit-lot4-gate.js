'use strict';
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const session=fs.readFileSync('api/session.js','utf8'),incidents=fs.readFileSync('api/play-incidents.js','utf8');
(async()=>{
let warning=0;const ctx={redisCommand:async()=>[1,'1','1','{"version":1}',0],keyFor:x=>x,reservationKeyFor:x=>x,accessKeyFor:x=>x,writeReservationKeyFor:x=>x,hostWriteKeyFor:x=>x,TTL_SECONDS:10,SESSION_CAS_LUA:'test',PARTICIPANT_CAS_LUA:'test',console:{warn(){warning++}}};
for(const name of ['atomicWriteSession','atomicParticipantWriteSession']){
const a=session.indexOf('async function '+name),b=session.indexOf('\n}',a)+2;const fn=vm.runInNewContext(session.slice(a,b)+'\n'+name,ctx);assert.equal((await fn('1234',{},0,1,'a','b')).payload.version,1);}
assert.equal(warning,2);assert.equal((session.match(/archiveOK and archiveResult == 1/g)||[]).length,2);
let updates=0;const seen=new Set(),module={exports:{}};
vm.runInNewContext(incidents,{module,process:{env:{UPSTASH_REDIS_REST_URL:'https://fake',UPSTASH_REDIS_REST_TOKEN:'fake'}},AbortSignal:{timeout:()=>({})},fetch:async(url,o)=>{const a=JSON.parse(o.body),key=a[2]==='3'?a[5]:null;if(key&&seen.has(key))return{ok:true,json:async()=>({result:2})};if(key)seen.add(key);updates++;return{ok:true,json:async()=>({result:1})}}});
const post=async(body,query={})=>{const out={};await module.exports({method:'POST',body,query,headers:{}},{setHeader(){},status(v){out.status=v;return this},json(v){out.body=v;return this}});return out};
const events=[{kind:'save',reason:'error'}],id='a'.repeat(32);assert.equal((await post(events,{batch:id})).status,200);assert.equal((await post(events,{batch:id})).body.duplicate,true);assert.equal((await post(events)).status,200);assert.equal((await post(events,{batch:'bad'})).status,400);assert.equal(updates,2);
console.log('Audit API lot 4: OK');
})().catch(e=>{console.error(e);process.exitCode=1});
