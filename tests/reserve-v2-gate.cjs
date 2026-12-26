'use strict';
const assert=require('node:assert/strict');
process.env.UPSTASH_REDIS_REST_URL='https://invalid.local';
process.env.UPSTASH_REDIS_REST_TOKEN='test-token';
const requests=[],replays=new Map();let newRooms=0;
global.fetch=async(url,options)=>{
 assert.equal(url,'https://invalid.local');
 const c=JSON.parse(options.body),keyCount=+c[2],keys=c.slice(3,3+keyCount),args=c.slice(3+keyCount);
 requests.push({keyCount,keys,args});
 let result;
 if(keyCount===8&&replays.has(keys[7]))result=[2,replays.get(keys[7])];
 else if(keyCount===8){replays.set(keys[7],args[6]);newRooms++;result=[1,1,1];}
 else if(keyCount===7){newRooms++;result=[1,1,1];}
 else throw Error('unexpected command');
 return {ok:true,json:async()=>({result})};
};
const v1=require('../api/reserve-code.js');
const {rewrites}=require('../vercel.json');
assert.deepEqual(rewrites,[{source:'/api/reserve-code-v2',destination:'/api/reserve-code?reserveVersion=2'}]);
// Simulate the documented same-project rewrite's query injection.
const v2=(req,res)=>v1({...req,query:{...req.query,reserveVersion:'2'}},res);
async function post(handler,query={},headers={origin:'https://capgui13.github.io','x-real-ip':'192.0.2.1'},method='POST'){
 const out={headers:{}};await handler({method,query,headers},{setHeader(k,v){out.headers[k]=v},status(v){out.status=v;return this},json(v){out.body=v;return this},end(){return this}});return out;
}
(async()=>{
 const id='a'.repeat(32);
 const a=await post(v2,{requestId:id}),b=await post(v2,{requestId:id});
 assert.equal(a.status,201);assert.deepEqual(a.body,b.body);assert.equal(newRooms,1);assert.equal(requests.length,2);
 assert.equal(requests[0].keyCount,8);assert.equal(requests[0].keys[7],requests[1].keys[7]);assert.match(a.body.code,/^\d{4}$/);assert.match(a.body.hostWriteKey,/^[A-Za-z0-9_-]{43}$/);
 assert.equal((await post(v2,{})).status,400);assert.equal((await post(v2,{requestId:['a','b']})).status,400);
 assert.equal((await post(v2,{requestId:id},{origin:'https://unapproved.invalid'})).status,403);
 assert.equal((await post(v2,{},undefined,'OPTIONS')).status,204);assert.equal(requests.length,2);
 await post(v2,{requestId:id},{origin:'https://capgui13.github.io','x-real-ip':'192.0.2.2'});
 assert.equal(newRooms,2);assert.notEqual(requests[2].keys[7],requests[0].keys[7]);
 const old=await post(v1,{requestId:id});assert.equal(old.status,201);assert.equal(requests[3].keyCount,7);assert.equal(newRooms,3);
 console.log('Reserve v2 API: replay, CORS, token/IP scope, legacy and validation OK');
})().catch(e=>{console.error(e);process.exitCode=1});
