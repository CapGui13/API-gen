/* Local-only transport proof; not imported by the PLAY index. */
(function(root){
 'use strict';
 const ns='neon-beta-v1',legacyOrigin='https://api-gen-beta.vercel.app';
 if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(root.location.origin))throw Error('Local transport proof only');
 root.playNetworkFetch=async(label,raw,options={})=>{
  const u=new URL(String(raw),root.location.href);
  if(u.origin!==legacyOrigin || !['/api/reserve-code','/api/session'].includes(u.pathname))throw Error('Operation unavailable in contingency transport proof');
  const meth=String(options.method||'GET').toUpperCase();
  const o={...options,cache:'no-store',redirect:'error',credentials:'omit'};
  const local=new URL(u.pathname+u.search,root.location.origin);
  local.searchParams.set('namespace',ns);
  if(u.pathname==='/api/reserve-code'){
   if(meth!=='POST')throw Error('Reservation method invalid');
   const bytes=root.crypto.getRandomValues(new Uint8Array(16));
   local.searchParams.set('requestId',Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join(''));
  }
  if(meth==='POST'&&u.pathname==='/api/session'){
   const data=JSON.parse(o.body||'{}');
   if(!['activate-room','register-participant'].includes(data.action))throw Error('Non-core action disabled');
  }
  if(meth==='PUT'){
   const h=new Headers(o.headers||{});
   if(h.has('X-Bridge-Participant-Id')){
    const {state,expectedVersion}=JSON.parse(o.body);
    const hist=state.deals[state.boardIndex].auctionHistory;
    const entry=hist.at(-1);
    if(!entry)throw Error('Guest call missing');
    o.method='POST';o.body=JSON.stringify({action:'guest-call',code:state.roomCode,expectedVersion,patch:{type:'call',boardIndex:state.boardIndex,seat:entry.seat,call:entry.call}});
   }
  }
  const resp=await root.fetch(local.href,o);
  // Never trigger old reserve fallback.
  if(u.pathname==='/api/reserve-code'&&[404,405].includes(resp.status))throw Error('Contingency reserve unavailable');
  return resp;
 };
})(globalThis);
