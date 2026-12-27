import fs from 'node:fs';import crypto from 'node:crypto';import {execFileSync} from 'node:child_process';import assert from 'node:assert/strict';import {createRequire} from 'node:module';
const pinned='45b9b4e62b96581a95e8bd665090f7152ae36f5d';
const sha=x=>crypto.createHash('sha256').update(x).digest('hex');
const folder=new URL('../client/',import.meta.url);
export function v19FixtureFiles(repo){
 const read=name=>execFileSync('git',['-C',repo,'show',pinned+':'+name],{encoding:'utf8'});
 let storage=read('session-storage.js');const parser=read('deal-parser.js');
 assert.equal(sha(storage),'57e152e65d368a13d853da31ecd2b0c269990ddbb6b647d84d4dbed6c02e83a6');
 assert.equal(sha(parser),'d912b4d39d8d87b85845e82880c2e41db2c994db7c8a811584952a2b3429d980');
 // Only persistent keys are changed. All reserve/activate/register/get/put logic
 // executes the exact V19 source, and its fetch is injected by the local harness.
 storage=storage.replace("'bridgeSessionAccessKeysV1'","'playNeonBetaV1:bridgeSessionAccessKeysV1'").replace("'bridgeSessionHostWriteKeysV1'","'playNeonBetaV1:bridgeSessionHostWriteKeysV1'");
 return new Map([['/fixture.html',['text/html',fs.readFileSync(new URL('neon-v19-fixture.html',folder))]],['/neon-v19-transport.js',['text/javascript',fs.readFileSync(new URL('neon-v19-transport.js',folder))]],['/v19-session-storage.js',['text/javascript',storage]],['/v19-deal-parser.js',['text/javascript',parser]]]);
}
export async function runV19Proof(base,stateFor){
 const deps=createRequire(process.env.PLAY_NEON_BROWSER_DEPS);
 const chromium=requireDefault(await import(deps.resolve('@sparticuz/chromium'))),{chromium:pw}=deps('playwright-core');
 const browser=await pw.launch({executablePath:await chromium.executablePath(),args:chromium.args,headless:true});
 let checks=0,localRequests=0,externalRequests=0;const failures=[];const eq=(a,b)=>{assert.deepEqual(a,b);checks++;};
 try{
  const c1=await browser.newContext({serviceWorkers:'block'}),c2=await browser.newContext({serviceWorkers:'block'});
  for(const ctx of [c1,c2]){
   await ctx.route('**/*',async r=>{const url=new URL(r.request().url());if(url.origin!==base){externalRequests++;return r.abort();}localRequests++;await r.continue();});
   await ctx.addInitScript(()=>{localStorage.setItem('bridgeSessionAccessKeysV1','old-access-sentinel');localStorage.setItem('bridgeSessionHostWriteKeysV1','old-host-sentinel');});
  }
  const h=await c1.newPage(),g=await c2.newPage();for(const p of [h,g])p.on('pageerror',e=>failures.push(e.message));
  await Promise.all([h.goto(base+'/fixture.html'),g.goto(base+'/fixture.html')]);
  const code=await h.evaluate(()=>reserveFreshRoomCode());eq(/^\d{4}$/.test(code),true);
  eq(await h.evaluate(c=>activateRoomAccess(c),code),true);
  const a=await h.evaluate(c=>getSessionAccessKey(c),code);
  const s=stateFor(code),p1=s.participants[1].id,p2=s.participants[2].id;
  const secret1='s_'+'c'.repeat(48),secret2='s_'+'d'.repeat(48);
  eq(await h.evaluate(([c,p,k])=>registerSessionParticipantCredential(c,p,k),[code,p1,secret1]),true);
  eq(await h.evaluate(([c,p,k])=>registerSessionParticipantCredential(c,p,k),[code,p2,secret2]),true);
  eq(await g.evaluate(([c,k])=>rememberSessionAccessKey(c,k),[code,a]),true);
  eq(await g.evaluate(c=>getSessionHostWriteKey(c),code),null);
  // Actual V19 parser validates the host-generated fixture before persistence.
  eq(await h.evaluate(d=>validateDealSemantics(d,'fixture').dealer,s.deals[0]),'N');
  const first=await h.evaluate(([c,state])=>pushSessionState(c,state,0,{retriesLeft:0}),[code,s]);eq(first.version,1);
  eq((await g.evaluate(c=>pullSessionState(c),code)).state,s);
  const h1=structuredClone(s);h1.deals[0].auctionHistory=[{seat:'N',call:'1S'}];
  eq((await h.evaluate(([c,state])=>pushSessionState(c,state,1,{retriesLeft:0}),[code,h1])).version,2);
  const g1=await g.evaluate(c=>pullSessionState(c),code);eq(g1.version,2);
  g1.state.deals[0].auctionHistory.push({seat:'E',call:'PASS'});
  // Guest tries a non-authority field change too; transport sends only explicit call.
  g1.state.chatMessages=[{text:'not-a-permitted-guest-mutation'}];
  const result=await g.evaluate(([c,state,participantId,reconnectSecret])=>pushSessionState(c,state,2,{retriesLeft:0,participantCredential:{participantId,reconnectSecret}}),[code,g1.state,p1,secret1]);
  eq(result.version,3);eq(result.state.chatMessages,[]);eq(result.state.deals[0].auctionHistory.length,2);
  eq((await h.evaluate(c=>pullSessionState(c),code)).state,result.state);
  await Promise.all([h.reload(),g.reload()]);
  eq((await h.evaluate(c=>pullSessionState(c),code)).version,3);eq((await g.evaluate(c=>pullSessionState(c),code)).version,3);
  for(const p of [h,g])eq(await p.evaluate(()=>[localStorage.getItem('bridgeSessionAccessKeysV1'),localStorage.getItem('bridgeSessionHostWriteKeysV1')]),['old-access-sentinel','old-host-sentinel']);
  eq(await g.evaluate(c=>getSessionHostWriteKey(c),code),null);eq(externalRequests,0);eq(failures,[]);
  console.log(JSON.stringify({v19BrowserProof:true,checks,localRequests,externalRequests,source:pinned,browser:browser.version(),note:'two isolated contexts; storage transport only, no graphical PLAY or WebRTC/Pusher/TURN'}));
  await Promise.all([c1.close(),c2.close()]);
 }finally{await browser.close();}
}
function requireDefault(m){return m.default||m;}
