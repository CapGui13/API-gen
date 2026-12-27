'use strict';
// Explicit, fail-closed routing for a new backend. Never fall through to Redis
// if a namespace was supplied (including malformed/disabled namespaces).
const {createEmergencyStore,StoreError}=require('../prototype/neon-emergency-v1/lib/neon-emergency-store');
const NS=new Set(['neon-normal-v1','neon-beta-v1']);
const DEFAULT_ORIGIN='https://capgui13.github.io';
const allowedHeaders='Content-Type, X-Bridge-Session-Key, X-Bridge-Host-Write-Key, X-Bridge-Participant-Id, X-Bridge-Reconnect-Secret';
const own=(o,k)=>Object.prototype.hasOwnProperty.call(o||{},k);
function header(req,key){const x=req.headers?.[key];return typeof x==='string'?x.trim():'';}
function body(req){let v=req.body;if(typeof v==='string'){try{v=JSON.parse(v);}catch{throw new StoreError(400,'invalid-json');}}if(!v||typeof v!=='object'||Array.isArray(v))throw new StoreError(400,'invalid-body');return v;}
function auth(req){return {accessKey:header(req,'x-bridge-session-key'),hostWriteKey:header(req,'x-bridge-host-write-key'),participantId:header(req,'x-bridge-participant-id'),reconnectSecret:header(req,'x-bridge-reconnect-secret')};}
function error(res,status,code,extra={}){res.status(status).json({error:code,...extra});return true;}
function makeRouter({enabled=()=>process.env.PLAY_NEON_CONTINGENCY_ENABLED==='1',storeProvider,subjectProvider,allowedOrigins=new Set([DEFAULT_ORIGIN])}){
 return async function route(kind,req,res){
  if(!own(req.query,'namespace'))return false;
  const n=req.query.namespace;
  res.setHeader('Cache-Control','no-store, no-cache, must-revalidate');res.setHeader('Vary','Origin');
  const origin=header(req,'origin');
  if(origin&&!allowedOrigins.has(origin))return error(res,403,'origin-forbidden');
  if(origin)res.setHeader('Access-Control-Allow-Origin',origin);
  res.setHeader('Access-Control-Allow-Methods','GET, POST, PUT, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers',allowedHeaders);
  res.setHeader('Access-Control-Max-Age','600');
  if(typeof n!=='string'||!NS.has(n))return error(res,400,'namespace-invalid');
  if(!enabled())return error(res,503,'contingency-disabled');
  if(req.method==='OPTIONS'){res.status(204).end();return true;}
  try{
   const a=auth(req);const code=req.query.code;let result;
   if(kind==='reserve'){
    if(req.method!=='POST')return error(res,405,'method-not-allowed');
    const subject=subjectProvider(req);if(!subject)return error(res,503,'trusted-client-address-unavailable');
    const requestId=req.query.requestId;
    if(typeof requestId!=='string'||!/^[a-f0-9]{32}$/.test(requestId))return error(res,400,'invalid-request-id');
    result=await storeProvider().reserve(n,{subject,requestId});
    res.status(201).json(result);return true;
   }
   if(kind!=='session')return error(res,501,'contingency-operation-unavailable');
   if(!a.accessKey)return error(res,401,'room-access-required');
   if(!/^[A-Za-z0-9_-]{43}$/.test(a.accessKey))return error(res,403,'room-access-invalid');
   if(req.method==='GET'){
    result=await storeProvider().get(n,code,a);
   }else if(req.method==='POST'){
    const b=body(req);
    if(b.action==='activate-room'){result=await storeProvider().activate(n,b.code,a);result={...result,ok:true};}
    else if(b.action==='register-participant'){result=await storeProvider().register(n,b.code,a,b);result={...result,ok:true};}
    else if(b.action==='guest-call'){
     if(a.hostWriteKey&&a.participantId)return error(res,400,'ambiguous-write-authority');
     result=await storeProvider().patchGuest(n,b.code,a,b);result={...result,restricted:true};
    }else return error(res,501,'contingency-operation-unavailable');
   }else if(req.method==='PUT'){
    if(!a.hostWriteKey||a.participantId||a.reconnectSecret)return error(res,403,'explicit-host-write-required');
    const written=await storeProvider().putHost(n,code,a,body(req));
    // V19 host acknowledgements intentionally omit state. Returning JSONB
    // state here activates restricted-state reconciliation and key-order churn.
    result={version:written.version,updatedAt:written.updatedAt,...(written.unchanged?{unchanged:true}:{})};
   }else return error(res,405,'method-not-allowed');
   res.status(200).json(result);return true;
  }catch(e){
   if(e instanceof StoreError){if(e.status===429)res.setHeader('Retry-After','60');return error(res,e.status,e.code,e.current===undefined?{}:{current:e.current});}
   // Do not leak credentials, DSNs, query details, or backend-specific internals.
   return error(res,503,'contingency-storage-unavailable');
  }
 };
}
let store;
function getStore(){
 if(store)return store;
 const url=process.env.PLAY_NEON_CONTINGENCY_DATABASE_URL,key=process.env.PLAY_NEON_CONTINGENCY_REPLAY_KEY;
 if(!url||!key||!/^[a-f0-9]{64}$/i.test(key))throw Error('contingency-configuration-invalid');
 const parsed=new URL(url);
 if(!['postgres:','postgresql:'].includes(parsed.protocol)||parsed.searchParams.get('sslmode')!=='verify-full')throw Error('contingency-verified-tls-required');
 const {Pool}=require('pg');
 const pool=new Pool({connectionString:url,max:2,connectionTimeoutMillis:5000,idleTimeoutMillis:10000});
 pool.on('error',()=>{});
 store=createEmergencyStore({pool,replayKey:Buffer.from(key,'hex')});return store;
}
function trustedSubject(req){
 // Only Vercel's platform-assigned forwarded IP (not a caller's JSON/header
 // subject, nor arbitrary X-Forwarded-For). Deployment must verify this trust boundary.
 if(process.env.VERCEL!=='1')return null;
 const ip=header(req,'x-vercel-forwarded-for');
 if(!ip||ip.includes(',')||!require('node:net').isIP(ip))return null;
 return ip;
}
const route=makeRouter({storeProvider:getStore,subjectProvider:trustedSubject});
module.exports={route,makeRouter};
