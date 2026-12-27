import http from 'node:http';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import crypto from 'node:crypto';import net from 'node:net';import {spawn,spawnSync} from 'node:child_process';import {once} from 'node:events';import assert from 'node:assert/strict';import {createRequire} from 'node:module';
const require=createRequire(import.meta.url),deps=createRequire(process.env.PLAY_NEON_TEST_DEPS||new URL('../package.json',import.meta.url));const {Pool}=deps('pg');const {createEmergencyStore,_test}=require('../lib/neon-emergency-store.js');
const port=await new Promise((resolve,reject)=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});s.on('error',reject);});const dir=fs.mkdtempSync(path.join(os.tmpdir(),'play-neon-local-'));const ownerPass=crypto.randomBytes(24).toString('hex'),appPass=crypto.randomBytes(24).toString('hex');
const nativeBin=process.env.PLAY_NEON_PG_BIN||path.join(path.dirname(deps.resolve('embedded-postgres')),'../../@embedded-postgres/linux-x64/native/bin');
// Use native binaries directly, not the package's automatic process exit hooks.
let owner,app,pgProcess,httpServer,graphicalRelay,closing=false;let checks=0;
async function startNative(){const data=path.join(dir,'db'),pw=path.join(dir,'pw');fs.writeFileSync(pw,ownerPass+'\n',{mode:0o600});const init=spawnSync(path.join(nativeBin,'initdb'),['-D',data,'--auth=scram-sha-256','--username=postgres','--pwfile='+pw,'--locale=C'],{encoding:'utf8',env:{...process.env,LC_ALL:'C'}});fs.unlinkSync(pw);if(init.status!==0)throw Error('native initdb failed: '+String(init.stderr).slice(0,200));pgProcess=spawn(path.join(nativeBin,'postgres'),['-D',data,'-p',String(port),'-c','listen_addresses=127.0.0.1','-c','unix_socket_directories='],{env:{...process.env,LC_ALL:'C'},stdio:['ignore','ignore','pipe']});await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('PostgreSQL startup timeout')),15000);pgProcess.once('exit',code=>{clearTimeout(timer);reject(Error('PostgreSQL early exit: '+code));});pgProcess.stderr.on('data',d=>{if(String(d).includes('database system is ready to accept connections')){clearTimeout(timer);resolve();}});});}
const ok=(x,msg)=>{assert(x,msg);checks++;};const eq=(a,b)=>{assert.deepEqual(a,b);checks++;};const rejects=async(p,status,code)=>{await assert.rejects(p,e=>e.status===status&&(!code||e.code===code),code);checks++;};
const N='neon-normal-v1',B='neon-beta-v1',rid=i=>'request_id_'+String(i).padStart(16,'0'),pid='p_'+ 'a'.repeat(30),pid2='p_'+ 'b'.repeat(30),secret='s_'+ 'c'.repeat(48),secret2='s_'+ 'd'.repeat(48),fake='s_'+ 'e'.repeat(48);let now=Date.now();const replayKey=crypto.randomBytes(32);let next=4500;
const stateFor=code=>({roomCode:code,deferredRoomMode:false,boardIndex:0,participants:[{id:'host',name:'Host'},{id:pid,name:'Guest'},{id:pid2,name:'Other'}],seatAssignment:{N:'host',E:pid,S:null,W:pid2},deals:[{board:1,dealer:'N',vulnerable:'None',hands:{N:{S:'AKQJT98765432',H:'',D:'',C:''},E:{S:'',H:'AKQJT98765432',D:'',C:''},S:{S:'',H:'',D:'AKQJT98765432',C:''},W:{S:'',H:'',D:'',C:'AKQJT98765432'}},auctionHistory:[]}],chatMessages:[]});
try{
 await startNative();owner=new Pool({host:'127.0.0.1',port,user:'postgres',password:ownerPass,database:'postgres',max:8});owner.on('error',e=>{if(!closing)console.error('owner idle error',e.code);});
 console.log('native server', (await owner.query('SELECT version()')).rows[0].version);eq((await owner.query('SHOW listen_addresses')).rows[0].listen_addresses,'127.0.0.1');
 await owner.query('CREATE SCHEMA legacy_test; CREATE TABLE legacy_test.sentinel(value text); INSERT INTO legacy_test.sentinel VALUES (\'untouched\')');await owner.query(fs.readFileSync(new URL('../sql/neon-emergency-v1.sql',import.meta.url),'utf8'));
 await owner.query(`CREATE ROLE emergency_test_app LOGIN PASSWORD '${appPass}'; GRANT USAGE ON SCHEMA play_emergency_v1 TO emergency_test_app; GRANT SELECT,INSERT,UPDATE ON ALL TABLES IN SCHEMA play_emergency_v1 TO emergency_test_app;`);
 app=new Pool({host:'127.0.0.1',port,user:'emergency_test_app',password:appPass,database:'postgres',max:20});app.on('error',e=>{if(!closing)console.error('app idle error',e.code);});await assert.rejects(app.query('SELECT * FROM legacy_test.sentinel'),/permission denied/);checks++;await assert.rejects(app.query('DELETE FROM play_emergency_v1.rooms'),/permission denied/);checks++;
 const store=createEmergencyStore({pool:app,replayKey,clock:()=>now,randomCode:()=>String(next++)});
 await rejects(store.reserve('redis-legacy',{subject:'a',requestId:rid(1)}),400,'namespace-required');await rejects(store.reserve(N,{subject:'',requestId:'bad'}),400);
 // 20 concurrent requests with the exact same trusted subject/request ID: one allocation.
 const rr=await Promise.all(Array.from({length:20},()=>store.reserve(N,{subject:'same-trusted-client',requestId:rid(1)})));for(const v of rr)eq(v,rr[0]);const a=rr[0];eq((await owner.query('SELECT count(*)::int AS n FROM play_emergency_v1.rooms')).rows[0].n,1);
 const sql=await owner.query('SELECT encrypted_response FROM play_emergency_v1.request_replays');ok(!sql.rows[0].encrypted_response.includes(a.accessKey));ok(!sql.rows[0].encrypted_response.includes(a.hostWriteKey));
 eq((await owner.query('SELECT expires_at-created_at AS ttl FROM play_emergency_v1.rooms WHERE id=$1',[a.roomId])).rows[0].ttl.minutes,2);
 const separate=createEmergencyStore({pool:app,replayKey,clock:()=>now,randomCode:()=>a.code});const b=await separate.reserve(B,{subject:'same-trusted-client',requestId:rid(1)});eq(b.code,a.code);ok(b.roomId!==a.roomId);ok(b.accessKey!==a.accessKey);
 await rejects(store.activate(N,a.code,{accessKey:a.accessKey,hostWriteKey:b.hostWriteKey}),403);await rejects(store.get(N,a.code,{accessKey:b.accessKey}),403);await rejects(store.get(N,a.code,{accessKey:a.accessKey}),404,'session-not-started');await rejects(store.get(N,'9999',{accessKey:b.accessKey}),403,'room-access-invalid');await rejects(store.get(N,a.code,{}),401);
 await store.activate(N,a.code,a);const activeExp=(await owner.query('SELECT expires_at FROM play_emergency_v1.rooms WHERE id=$1',[a.roomId])).rows[0].expires_at.getTime();eq(activeExp-now,_test.TTL.active);now+=1000;await store.activate(N,a.code,a);eq((await owner.query('SELECT expires_at FROM play_emergency_v1.rooms WHERE id=$1',[a.roomId])).rows[0].expires_at.getTime(),activeExp);
 await rejects(store.putHost(N,a.code,a,{state:stateFor(a.code),expectedVersion:0}),403,'unregistered-assigned-participant');
 await store.register(N,a.code,a,{participantId:pid,reconnectSecret:secret});await store.register(N,a.code,a,{participantId:pid2,reconnectSecret:secret2});await store.register(N,a.code,a,{participantId:pid,reconnectSecret:secret});await rejects(store.register(N,a.code,a,{participantId:pid,reconnectSecret:fake}),409);
 await rejects(store.register(N,a.code,{accessKey:a.accessKey,hostWriteKey:b.hostWriteKey},{participantId:pid,reconnectSecret:secret}),403);
 const state=stateFor(a.code);let malformed=structuredClone(state);malformed.deals[0].hands.N.S='AK';await rejects(store.putHost(N,a.code,a,{state:malformed,expectedVersion:0}),400,'invalid-live-state');
 malformed=structuredClone(state);malformed.deferredRoomMode=true;await rejects(store.putHost(N,a.code,a,{state:malformed,expectedVersion:0}),400);
 malformed=structuredClone(state);malformed.chatMessages=[{text:'x'.repeat(512*1024)}];await rejects(store.putHost(N,a.code,a,{state:malformed,expectedVersion:0}),413);
 malformed=structuredClone(state);malformed.hostWriteKey=a.hostWriteKey;await rejects(store.putHost(N,a.code,a,{state:malformed,expectedVersion:0}),400,'secret-in-state');
 malformed=structuredClone(state);malformed.deals[0].hidden={hostWriteKey:a.hostWriteKey};await rejects(store.putHost(N,a.code,a,{state:malformed,expectedVersion:0}),400,'secret-or-unsafe-key-in-state');await rejects(store.register(N,a.code,a,{participantId:123,reconnectSecret:secret}),400);await rejects(store.get(N,Number(a.code),a),400,'invalid-code');
 let v=await store.putHost(N,a.code,a,{state,expectedVersion:0});eq(v.version,1);eq(v.state,state);eq((await store.get(N,a.code,{accessKey:a.accessKey})).state,state);let oldv=v;now+=2000;let no=await store.putHost(N,a.code,a,{state,expectedVersion:1});eq(no.version,1);eq(no.updatedAt,oldv.updatedAt);ok(no.unchanged);
 const transient={...state,savedAt:now};no=await store.putHost(N,a.code,a,{state:transient,expectedVersion:1});eq(no.version,1);eq(no.updatedAt,oldv.updatedAt);eq(no.state,state);ok(no.unchanged);
 const s1=structuredClone(state);s1.deals[0].auctionHistory=[{seat:'N',call:'1S'}];v=await store.putHost(N,a.code,a,{state:s1,expectedVersion:1});eq(v.version,2);const guest={accessKey:a.accessKey,participantId:pid,reconnectSecret:secret};
 const cp={expectedVersion:2,patch:{type:'call',boardIndex:0,seat:'E',call:'PASS'}};await rejects(store.patchGuest(N,a.code,{...guest,reconnectSecret:fake},cp),403);await rejects(store.patchGuest(N,a.code,{...guest,participantId:pid2,reconnectSecret:secret2},cp),403);await rejects(store.patchGuest(N,a.code,guest,{...cp,patch:{...cp.patch,call:'1C'}}),400);await rejects(store.patchGuest(N,a.code,guest,{...cp,patch:{...cp.patch,seat:'S'}}),403);await rejects(store.patchGuest(N,a.code,guest,{...cp,patch:{...cp.patch,hands:{}}}),400);await rejects(store.patchGuest(N,a.code,guest,{...cp,patch:{...cp.patch,boardIndex:1}}),400);await rejects(store.patchGuest(N,a.code,guest,{...cp,expectedVersion:1}),409);
 // Two simultaneous guest actions: exactly one commits, second returns actual 409.
 const race=await Promise.allSettled([store.patchGuest(N,a.code,guest,cp),store.patchGuest(N,a.code,guest,{...cp,patch:{...cp.patch,call:'X'}})]);eq(race.filter(x=>x.status==='fulfilled').length,1);eq(race.filter(x=>x.status==='rejected'&&x.reason.code==='version-conflict').length,1);v=await store.get(N,a.code,guest);eq(v.version,3);eq(v.state.deals[0].auctionHistory.length,2);eq(v.state.deals[0].hands,state.deals[0].hands);eq(v.state.seatAssignment,state.seatAssignment);
 await rejects(store.patchGuest(N,a.code,guest,{expectedVersion:3,patch:{type:'call',boardIndex:0,seat:'S',call:'PASS'}}),403); // no robot auto-call.
 const nextState=structuredClone(v.state);nextState.deals[0].auctionHistory.push({seat:'S',call:'PASS'});v=await store.putHost(N,a.code,a,{state:nextState,expectedVersion:3});eq(v.version,4);
 const p2={accessKey:a.accessKey,participantId:pid2,reconnectSecret:secret2};const hostChange=structuredClone(v.state);hostChange.deals[0].auctionHistory.push({seat:'W',call:'PASS'});
 const concurrent=await Promise.allSettled([store.putHost(N,a.code,a,{state:hostChange,expectedVersion:4}),store.patchGuest(N,a.code,p2,{expectedVersion:4,patch:{type:'call',boardIndex:0,seat:'W',call:'PASS'}})]);eq(concurrent.filter(x=>x.status==='fulfilled').length,1);eq(concurrent.filter(x=>x.status==='rejected'&&x.reason.code==='version-conflict').length,1);v=await store.get(N,a.code,guest);eq(v.version,5);eq(v.state.deals[0].auctionHistory.length,4);
 // Non-existing / expired / cross namespace are indistinguishable auth failures, and physical rows retained.
 const expiry=(await owner.query('SELECT expires_at FROM play_emergency_v1.rooms WHERE id=$1',[a.roomId])).rows[0].expires_at.getTime();eq(expiry-now,_test.TTL.session);now=expiry+1;await rejects(store.get(N,a.code,guest),403,'room-access-invalid');
 const replacement=await separate.reserve(N,{subject:'new-client',requestId:rid(12)});eq(replacement.code,a.code);ok(replacement.roomId!==a.roomId);eq((await owner.query('SELECT count(*)::int AS n FROM play_emergency_v1.rooms WHERE namespace=$1 AND code=$2',[N,a.code])).rows[0].n,2);await rejects(store.get(N,a.code,a),403);await rejects(store.get(N,a.code,replacement),404);
 // Reservation TTL expires, no room overwrite. Active TTL and independent namespace verified.
 now+=_test.TTL.reserve+1;await rejects(store.activate(N,replacement.code,replacement),403);const a3=await separate.reserve(N,{subject:'new-client',requestId:rid(12)});ok(a3.roomId!==replacement.roomId);eq(a3.code,a.code);eq((await owner.query('SELECT count(*)::int AS n FROM play_emergency_v1.rooms WHERE namespace=$1 AND code=$2',[N,a.code])).rows[0].n,3);
 await store.activate(N,a3.code,a3);now+=_test.TTL.active+1;await rejects(store.get(N,a3.code,a3),403);
 // Collision stress: 10 concurrent distinct requests / same code, exactly one active; no overwrite.
 const collisionStore=createEmergencyStore({pool:app,replayKey,clock:()=>now,randomCode:()=> '7777'});const collisions=await Promise.allSettled(Array.from({length:10},(_,i)=>collisionStore.reserve(N,{subject:'stress-'+i,requestId:rid(100+i)})));eq(collisions.filter(x=>x.status==='fulfilled').length,1);eq(collisions.filter(x=>x.status==='rejected'&&x.reason.status===503).length,9);eq((await owner.query('SELECT count(*)::int AS n FROM play_emergency_v1.rooms WHERE namespace=$1 AND code=\'7777\'',[N])).rows[0].n,1);
 // Rate limit, replay idempotence doesn't consume another unit, no failed requests allocate room.
 now+=61_000;const limited=createEmergencyStore({pool:app,replayKey,clock:()=>now,randomCode:()=>String(next++),clientLimit:3,globalLimit:5});const l1=await limited.reserve(N,{subject:'limited',requestId:rid(201)});await limited.reserve(N,{subject:'limited',requestId:rid(202)});await limited.reserve(N,{subject:'limited',requestId:rid(203)});eq(await limited.reserve(N,{subject:'limited',requestId:rid(201)}),l1);await rejects(limited.reserve(N,{subject:'limited',requestId:rid(204)}),429);await limited.reserve(N,{subject:'other',requestId:rid(205)});await limited.reserve(N,{subject:'third',requestId:rid(206)});await rejects(limited.reserve(N,{subject:'fourth',requestId:rid(207)}),429);
 const counters=(await owner.query('SELECT subject_hash,count FROM play_emergency_v1.rate_buckets WHERE namespace=$1 AND minute_bucket=$2',[N,Math.floor(now/60000)])).rows;eq(counters.find(x=>x.subject_hash==='GLOBAL').count,5);eq((await owner.query('SELECT value FROM legacy_test.sentinel')).rows[0].value,'untouched');
 // Existing endpoint entry points, default legacy preflight preserved; explicit
 // namespace fails closed without flag, before production provider configuration.
 const oldEnv=process.env.PLAY_NEON_CONTINGENCY_ENABLED;delete process.env.PLAY_NEON_CONTINGENCY_ENABLED;
 const response=()=>({code:null,data:null,headers:{},setHeader(k,v){this.headers[k]=v;},status(n){this.code=n;return this;},json(x){this.data=x;},end(){}});
 for(const endpoint of ['reserve-code','session']){
  const handler=require('../../../api/'+endpoint+'.js');
  let r=response();await handler({method:'OPTIONS',headers:{origin:'https://capgui13.github.io'},query:{}},r);eq(r.code,204);
  r=response();await handler({method:'POST',headers:{origin:'https://capgui13.github.io'},query:{namespace:B}},r);eq(r.code,503);eq(r.data.error,'contingency-disabled');
  r=response();await handler({method:'POST',headers:{origin:'https://capgui13.github.io'},query:{namespace:'unknown'}},r);eq(r.code,400);
 }
 if(oldEnv!==undefined)process.env.PLAY_NEON_CONTINGENCY_ENABLED=oldEnv;
 // HTTP transport with real store, simulated trusted address supplied by test fixture.
 const {makeRouter}=require('../../../lib/neon-contingency-http.js');
 let enabled=false, legacy=0, storageCalls=0;
 const browserProof=process.env.PLAY_NEON_V19_REPO&&process.env.PLAY_NEON_BROWSER_DEPS?await import('./v19-browser-proof.mjs'):null;
 const fixtureFiles=browserProof?browserProof.v19FixtureFiles(process.env.PLAY_NEON_V19_REPO):null;
 const graphicalProof=process.env.PLAY_NEON_GRAPHICAL_ROOT&&browserProof?await import('./v19-graphical-proof.mjs'):null;
 const graphicalAssets=graphicalProof?graphicalProof.graphicalAssets(process.env.PLAY_NEON_V19_REPO,process.env.PLAY_NEON_GRAPHICAL_ROOT):null;
 const router=makeRouter({enabled:()=>enabled,storeProvider:()=>{storageCalls++;return store;},subjectProvider:()=> 'loopback-test-subject',allowedOrigins:new Set(['https://capgui13.github.io'])});
 httpServer=http.createServer(async(req,res)=>{
  const u=new URL(req.url,'http://127.0.0.1');
  if(graphicalAssets?.(u.pathname,res))return;
  const file=fixtureFiles?.get(u.pathname);if(file){res.setHeader('Content-Type',file[0]);res.end(file[1]);return;}
  req.query=Object.fromEntries(u.searchParams);
  let raw='';for await(const chunk of req)raw+=chunk;
  req.body=raw;
  res.status=n=>{res.statusCode=n;return res;};res.json=x=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(x));};
  if(!await router(u.pathname==='/api/reserve-code'?'reserve':'session',req,res)){legacy++;res.status(418).json({legacy:true});}
 });
 await new Promise(resolve=>httpServer.listen(0,'127.0.0.1',resolve));
 const base='http://127.0.0.1:'+httpServer.address().port;
 if(graphicalProof)graphicalRelay=graphicalProof.attachMockRelay(httpServer);
 const call=async(method,path,headers={},data)=>{const r=await fetch(base+path,{method,headers:{...(data?{'content-type':'application/json'}:{}),...headers},...(data?{body:JSON.stringify(data)}:{})});return {status:r.status,headers:r.headers,body:await r.json().catch(()=>null)};};
 const root='/api/session?namespace='+B, reserve='/api/reserve-code?namespace='+B+'&requestId='+'b'.repeat(32);
 eq((await call('POST','/api/reserve-code')).status,418);eq(legacy,1);
 eq((await call('POST',reserve)).status,503);eq(storageCalls,0);
 eq((await call('POST',reserve.replace(B,'redis'))).status,400);eq(storageCalls,0);
 enabled=true;
 eq((await call('POST',reserve,{'origin':'https://evil.example'})).status,403);eq(storageCalls,0);
 eq((await call('OPTIONS',reserve,{origin:'https://capgui13.github.io'})).status,204);eq(storageCalls,0);
 const reserved=await call('POST',reserve);eq(reserved.status,201);const room=reserved.body;eq(room.namespace,B);eq((await call('POST',reserve)).body,room);
 const host={'x-bridge-session-key':room.accessKey,'x-bridge-host-write-key':room.hostWriteKey};
 const visitor={'x-bridge-session-key':room.accessKey,'x-bridge-participant-id':pid,'x-bridge-reconnect-secret':secret};
 const url=root+'&code='+room.code;
 eq((await call('POST',root,host,{action:'activate-room',code:room.code})).body.ok,true);
 eq((await call('POST',root,host,{action:'register-participant',code:room.code,participantId:pid,reconnectSecret:secret})).body.ok,true);
 eq((await call('POST',root,host,{action:'register-participant',code:room.code,participantId:pid2,reconnectSecret:secret2})).status,200);
 const snapshot=stateFor(room.code);
 eq((await call('PUT',url,visitor,{state:snapshot,expectedVersion:0})).status,403);
 const writeAck=await call('PUT',url,host,{state:snapshot,expectedVersion:0});eq(writeAck.body.version,1);eq('state' in writeAck.body,false);
 eq((await call('GET',url,visitor)).body.state,snapshot);
 eq((await call('GET',url)).status,401);eq((await call('GET',url.replace(B,N),visitor)).status,403);
 const httpNext=structuredClone(snapshot);httpNext.deals[0].auctionHistory=[{seat:'N',call:'1S'}];
 eq((await call('PUT',url,host,{state:httpNext,expectedVersion:1})).body.version,2);
 const action={action:'guest-call',code:room.code,expectedVersion:2,patch:{type:'call',boardIndex:0,seat:'E',call:'PASS'}};
 const hr=await Promise.all([call('POST',root,visitor,action),call('POST',root,visitor,action)]);
 eq(hr.map(r=>r.status).sort(),[200,409]);eq(hr.find(r=>r.status===409).body.current.version,3);
 eq((await call('GET',url,visitor)).body.state.deals[0].auctionHistory.length,2);
 eq((await call('POST',root,host,{action:'navigation-presence',code:room.code})).status,501);
 eq((await call('POST',root,host,{action:'rotate-room-capabilities',code:room.code})).status,501);
 eq(legacy,1);eq((await owner.query('SELECT value FROM legacy_test.sentinel')).rows[0].value,'untouched');
 if(browserProof)await browserProof.runV19Proof(base,stateFor);
 if(graphicalProof)await graphicalProof.runGraphicalProof(base,graphicalRelay);
 console.log('HTTP transport: namespace gate, CORS, idempotency, host/guest CAS, rejected unsupported operations, legacy sentinel unchanged');
 console.log(JSON.stringify({ok:true,checks,nativePG:true,concurrentReplay:20,concurrentSameCodeDistinctRequests:10,concurrentGuestCAS:2,concurrentHostGuestCAS:2,oldStorageSentinel:'untouched',schema:'play_emergency_v1',externalServices:0,notes:'temporary local PG and loopback HTTP; no Pusher/TURN/production; no secrets emitted'}));
}catch(e){console.error('TEST FAILED',e?.message||'postgres startup failure');process.exitCode=1;}finally{closing=true;if(graphicalRelay)graphicalRelay.close();if(httpServer)await new Promise(r=>httpServer.close(r));if(app)await app.end();if(owner)await owner.end();await new Promise(r=>setTimeout(r,150));if(pgProcess&&pgProcess.exitCode===null){pgProcess.kill('SIGINT');await once(pgProcess,'exit').catch(()=>{});}fs.rmSync(dir,{recursive:true,force:true});}
