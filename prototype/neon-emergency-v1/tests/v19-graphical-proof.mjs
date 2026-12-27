import fs from 'node:fs';import path from 'node:path';import assert from 'node:assert/strict';import {createRequire} from 'node:module';import {execFileSync} from 'node:child_process';
const PIN='45b9b4e62b96581a95e8bd665090f7152ae36f5d',folder=new URL('../client/graphical/',import.meta.url),prefix='/neon-graphical/';
const mime={'.html':'text/html','.js':'application/javascript','.mjs':'application/javascript','.css':'text/css','.json':'application/json','.wasm':'application/wasm','.png':'image/png','.svg':'image/svg+xml','.pbn':'text/plain'};
export function graphicalAssets(repo,assembled){
 const code=name=>execFileSync('git',['-C',repo,'show',PIN+':'+name],{encoding:'utf8',maxBuffer:8*1024*1024});
 let page=code('index.html').replace(/<meta http-equiv="Content-Security-Policy"[^>]+>/, '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\' \'wasm-unsafe-eval\' \'unsafe-eval\'; style-src \'self\' \'unsafe-inline\'; img-src \'self\' data: blob:; connect-src \'self\' ws://127.0.0.1:*; worker-src \'self\' blob:; font-src \'self\' data:; object-src \'none\'; base-uri \'self\'">')
 .replace(/<link[^>]+(?:rel="preconnect"|rel="dns-prefetch"|rel="manifest")[^>]*>/g,'')
 .replace(/<title>[^<]+<\/title>/,'<title>PLAY — prototype graphique LOCAL non publiable</title>')
 .replace('<body class="on-landing-screen">','<body class="on-landing-screen"><p id="prototypeLabel" style="text-align:center;color:#fff;background:#7a3420;padding:5px">Prototype LOCAL · PONS · relais simulé · pas de service public</p>')
 .replace('<script defer src="bidding-rules.js"></script>','<script defer src="network-isolation.js"></script><script defer src="beta-storage.js"></script><script defer src="mock-peer.js"></script><script defer src="bidding-rules.js"></script>')
 .replace('<script defer src="ui-events.js"></script>','<script defer src="mode.js"></script><script defer src="ui-events.js"></script>');
 const table=new Map([['emergency.html',page]]);
 for(const f of ['mock-peer.js','network-isolation.js','mode.js'])table.set(f,fs.readFileSync(new URL(f,folder)));
 table.set('beta-storage.js',fs.readFileSync(path.join(assembled,'beta-storage.js'),'utf8').replace('PLAY-beta:v1:','PLAY-neon-graphical:beta-v1:'));
 for(const f of ['app.js','session-storage.js','network-guard.js']){
  let s=code(f).replace(/\blocalStorage\b/g,'playBetaLocalStorage').replace(/\bsessionStorage\b/g,'playBetaSessionStorage');
  table.set(f,s);
 }
 table.set('peer-connection.js',code('peer-connection.js').replace("const PEER_ID_PREFIX = 'bridge-bid-v1-';","const PEER_ID_PREFIX = 'bridge-bid-neon-beta-v1-';"));
 return (pathname,res)=>{
  if(!pathname.startsWith(prefix))return false;
  const name=decodeURIComponent(pathname.slice(prefix.length));
  if(table.has(name)){res.setHeader('content-type',mime[path.extname(name)]||'application/octet-stream');res.end(table.get(name));return true;}
  if(name.endsWith('.html')||name==='sw.js'||name.startsWith('.')||name.includes('..')||name.includes('\\')){res.statusCode=404;res.end();return true;}
  const root=path.resolve(assembled),p=path.resolve(root,name);if(!p.startsWith(root+'/')||!fs.existsSync(p)||!fs.statSync(p).isFile()){res.statusCode=404;res.end();return true;}
  res.setHeader('content-type',mime[path.extname(p)]||'application/octet-stream');fs.createReadStream(p).pipe(res);return true;
 };
}
export function attachMockRelay(server){
 const deps=createRequire(process.env.PLAY_NEON_BROWSER_DEPS),{WebSocketServer,WebSocket}=deps('ws');
 const relay=new WebSocketServer({server,path:'/mock-signal',maxPayload:2*1024*1024}),peers=new Map(),pairs=new Map();
 let messages=0;
 const send=(s,m)=>{if(s?.readyState===WebSocket.OPEN)s.send(JSON.stringify(m));};
 function closePair(cid){const p=pairs.get(cid);if(!p)return;pairs.delete(cid);for(const s of p)send(s,{op:'close',cid});}
 relay.on('connection',socket=>{
  socket.on('message',raw=>{let m;try{m=JSON.parse(raw);}catch{return;}messages++;
   if(m.op==='register'){
    if(typeof m.id!=='string'||(!/^bridge-bid-neon-beta-v1-[1-9]\d{3}$/.test(m.id)&&!/^fixture-guest-[a-f0-9-]{36}$/.test(m.id))||peers.has(m.id))return send(socket,{op:'error',type:'unavailable-id'});
    socket.peerId=m.id;peers.set(m.id,socket);return send(socket,{op:'registered'});
   }
   if(!socket.peerId)return;
   if(m.op==='connect'){
    const target=peers.get(m.target);if(!target)return send(socket,{op:'error',type:'peer-unavailable'});
    if(pairs.has(m.cid))return;
    pairs.set(m.cid,[socket,target]);
    send(target,{op:'incoming',from:socket.peerId,cid:m.cid,metadata:m.metadata});
    send(socket,{op:'connection-open',cid:m.cid});send(target,{op:'connection-open',cid:m.cid});return;
   }
   const pair=pairs.get(m.cid);if(!pair||!pair.includes(socket))return;const other=pair.find(x=>x!==socket);
   if(m.op==='data')send(other,{op:'data',cid:m.cid,data:m.data});else if(m.op==='close')closePair(m.cid);
  });
  socket.on('close',()=>{if(peers.get(socket.peerId)===socket)peers.delete(socket.peerId);for(const[cid,p]of pairs)if(p.includes(socket))closePair(cid);});
  socket.on('error',()=>{});
 });
 return {get messages(){return messages;},close(){for(const c of relay.clients)c.terminate();relay.close();}};
}
export async function runGraphicalProof(base,relay){
 const deps=createRequire(process.env.PLAY_NEON_BROWSER_DEPS),chromium=(await import(deps.resolve('@sparticuz/chromium'))).default,{chromium:pw}=deps('playwright-core');
 const browser=await pw.launch({executablePath:await chromium.executablePath(),args:chromium.args,headless:true});
 const c1=await browser.newContext({serviceWorkers:'block'}),c2=await browser.newContext({serviceWorkers:'block'}),external=[],errors=[],api=[];
 for(const c of [c1,c2]){
  await c.route('**/*',async r=>{if(new URL(r.request().url()).origin===base){if(process.env.PLAY_NEON_TEST_PUT_DELAY&&r.request().method()==='PUT'&&r.request().url().includes('/api/session'))await new Promise(x=>setTimeout(x,Number(process.env.PLAY_NEON_TEST_PUT_DELAY)));return r.continue();}external.push(r.request().url());return r.abort();});
  await c.addInitScript(()=>{localStorage.setItem('PLAY-beta:v1:bridgeBidHostGameStatesIndexV1','old-beta-sentinel');localStorage.setItem('bridgeBidHostGameStatesIndexV1','old-normal-sentinel');});
 }
 const h=await c1.newPage(),g=await c2.newPage();for(const p of [h,g]){
  p.on('pageerror',e=>{errors.push(e.message);console.error('UI error',e.message);});p.on('dialog',d=>d.accept());
  p.on('response',r=>{if(r.url().includes('/api/'))api.push({path:new URL(r.url()).pathname,method:r.request().method(),status:r.status()});});
 }
 const state=p=>p.evaluate(()=>({code:currentRoomCode,role:myRole,seats:mySeats,participants:participants.map(x=>({id:x.id,name:x.name})),seatAssignment,boardIndex,auction:auctionHistory.map(x=>[x.seat,x.call]),done:!!deals&&isAuctionOver(auctionHistory),dd:!!deals?.[boardIndex]?.ddTable,turn:deals?currentTurnSeat(deals[boardIndex].dealer,auctionHistory):null,engine:robotEngine,cloudVersion:lastKnownCloudVersion}));
 const url=base+prefix+'emergency.html?namespace=neon-beta-v1';
 try{
  await h.goto(url);await h.locator('#createRoomBtn').click();await h.locator('#screen-lobby').waitFor({state:'visible',timeout:30000});
  const code=(await state(h)).code;assert(/^\d{4}$/.test(code));console.log('graphical host created',code);
  await g.goto(url);await g.locator('#joinCodeInput').fill(code);await g.locator('#joinRoomBtn').click();await g.locator('#nicknamePromptInput').fill('Invité test');await g.locator('#nicknamePromptInput').press('Enter');
  await g.locator('#screen-lobby').waitFor({state:'visible',timeout:30000});await h.waitForFunction(()=>participants.length===2);
  const guestId=(await state(h)).participants.find(x=>x.id!=='host').id;console.log('graphical guest joined');
  // Click the actual V19 seat picker in the live lobby.
  await h.locator('#seatAssignmentGrid button.seat-occupant-chip[data-seat="N"]').click();
  await h.locator('#seatAssignmentGrid [data-seat-select][data-seat="N"][data-participant-id="host"]').click();
  await h.waitForFunction(()=>seatAssignment.N==='host');
  await h.locator('#seatAssignmentGrid button.seat-occupant-chip[data-seat="S"]').click();
  await h.locator('#seatAssignmentGrid [data-seat-select][data-seat="S"][data-participant-id="'+guestId+'"]').click();
  await g.waitForFunction(()=>seatAssignment.S===myParticipantId);
  await h.waitForFunction(()=>!!getSessionAccessKey(currentRoomCode));
  await g.waitForFunction(()=>!!getSessionAccessKey(currentRoomCode));
  await h.locator('#randomDealCount').fill('2');await h.locator('#generateRandomDealsBtn').click();await h.waitForFunction(()=>pendingParsedDeals?.length===2);
  await h.locator('#startGameBtn').click();await h.locator('#screen-game').waitFor({state:'visible',timeout:120000});await g.locator('#screen-game').waitFor({state:'visible',timeout:120000});
  console.log('graphical game started',JSON.stringify(await state(h)),JSON.stringify(await state(g)));
  await h.evaluate(()=>{window.neonInflightObserved=0;window.neonQueueObserved=0;let previous='';setInterval(()=>{const sig=boardIndex+':'+auctionHistory.length;if(cloudPushInFlight&&sig!==previous&&previous)window.neonInflightObserved++;if(cloudPushQueued)window.neonQueueObserved++;previous=sig;},50);});
  async function finish(){
   for(let j=0;j<24;j++){
    await h.waitForFunction(()=>deals&&(isAuctionOver(auctionHistory)||!autoPassSeats.includes(currentTurnSeat(deals[boardIndex].dealer,auctionHistory))),{timeout:60000});
    const s=await state(h);if(s.done)return s;const actor=s.turn==='N'?h:g;await actor.waitForFunction(()=>deals&&mySeats.includes(currentTurnSeat(deals[boardIndex].dealer,auctionHistory)),{timeout:20000});
    await actor.locator('[data-ui-click="make-call"][data-call="PASS"]').click();
    await h.waitForFunction(len=>auctionHistory.length>len,s.auction.length,{timeout:20000});
   }throw Error('auction not complete');
  }
  const first=await finish();await h.waitForFunction(()=>!!deals?.[boardIndex]?.ddTable,{timeout:60000});await g.waitForFunction(()=>isAuctionOver(auctionHistory));assert.equal((await state(g)).auction.length,first.auction.length);
  console.log('graphical board complete',JSON.stringify(await state(h)));
  await h.waitForFunction(()=>lastKnownCloudVersion>0&&!cloudPushInFlight,{timeout:20000});
  const cloud=await h.evaluate(()=>pullSessionState(currentRoomCode));assert.deepEqual(cloud.state.deals[0].auctionHistory.map(x=>[x.seat,x.call]),first.auction);
  const idleStart=api.length,idleVersion=(await state(h)).cloudVersion;await h.waitForTimeout(5000);const idleDelta=api.length-idleStart,idleVersionDelta=(await state(h)).cloudVersion-idleVersion;console.log('graphical idle',idleDelta,idleVersionDelta);assert(idleDelta<=2&&idleVersionDelta<=2,'idle save storm');
  await h.locator('#skipNextBoardBtn').click();await h.waitForFunction(()=>boardIndex===1);await g.waitForFunction(()=>boardIndex===1);await finish();
  const second=await state(h);await h.waitForFunction(()=>!!deals?.[boardIndex]?.ddTable,{timeout:60000});
  console.log('graphical second board complete',JSON.stringify(second));
  await g.reload();await g.locator('#screen-game').waitFor({state:'visible',timeout:45000});await g.waitForFunction(()=>boardIndex===1&&isAuctionOver(auctionHistory),{timeout:30000});
  assert.deepEqual((await state(g)).auction,second.auction);
  await h.waitForFunction(()=>deals.every(d=>d.ddTable)&&!cloudPushInFlight&&!cloudPushQueued,{timeout:60000});
  const finalCloud=await h.evaluate(()=>pullSessionState(currentRoomCode));assert.equal(finalCloud.state.boardIndex,1);assert.deepEqual(finalCloud.state.deals[0].auctionHistory.map(x=>[x.seat,x.call]),first.auction);assert.deepEqual(finalCloud.state.deals[1].auctionHistory.map(x=>[x.seat,x.call]),second.auction);
  await h.waitForTimeout(2000);await h.waitForFunction(()=>!cloudPushInFlight&&!cloudPushQueued,{timeout:30000});
  const stableVersion=(await state(h)).cloudVersion,stablePuts=api.filter(x=>x.method==='PUT').length;await h.waitForTimeout(10000);const finalIdleVersion=(await state(h)).cloudVersion-stableVersion,finalIdlePuts=api.filter(x=>x.method==='PUT').length-stablePuts;
  assert.equal(finalIdleVersion,0,'version grew during idle');assert.equal(finalIdlePuts,0,'PUT during idle');assert(stablePuts<=3*(first.auction.length+second.auction.length)+12,'unexpected write count');
  console.log('graphical final 10s idle',JSON.stringify({stableVersion,stablePuts,finalIdleVersion,finalIdlePuts}));
  for(const p of [h,g])assert.deepEqual(await p.evaluate(()=>[localStorage.getItem('PLAY-beta:v1:bridgeBidHostGameStatesIndexV1'),localStorage.getItem('bridgeBidHostGameStatesIndexV1')]),['old-beta-sentinel','old-normal-sentinel']);
  const blocked=[...await h.evaluate(()=>neonProofBlocked),...await g.evaluate(()=>neonProofBlocked)];
  const inflight=await h.evaluate(()=>({mutations:window.neonInflightObserved,queueSamples:window.neonQueueObserved}));if(Number(process.env.PLAY_NEON_TEST_PUT_DELAY||0)>=600)assert(inflight.mutations>0&&inflight.queueSamples>0,'delayed PUT run did not observe concurrent local state changes');
  assert.deepEqual(external,[]);assert.deepEqual(errors,[]);assert(api.length>0&&api.every(x=>['/api/reserve-code','/api/session'].includes(x.path)));
  console.log(JSON.stringify({graphicalProof:true,firstBoard:first.auction,secondBoard:second.auction,guestReconnected:true,inflight,idleDelta,idleVersionDelta,finalIdlePuts,finalIdleVersion,stableVersion,stablePuts,putDelayMs:Number(process.env.PLAY_NEON_TEST_PUT_DELAY||0),api,blockedAttempts:blocked,externalRequests:external.length,relayMessages:relay.messages,source:PIN}));
 }catch(e){console.error('GRAPHICAL FAIL',e.message,JSON.stringify(await state(h).catch(()=>null)),JSON.stringify(await state(g).catch(()=>null)),{api,external,errors});throw e;}
 finally{await browser.close();}
}
