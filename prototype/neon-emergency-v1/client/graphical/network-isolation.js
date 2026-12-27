(function(root){
 'use strict';
 if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(location.origin))throw Error('Local graphical prototype only');
 const namespace='neon-beta-v1',legacy='https://api-gen-beta.vercel.app',real=root.fetch.bind(root);
 root.neonProofBlocked=[]; root.neonProofApi=[];
 root.fetch=async(input,init={})=>{
  const u=new URL(typeof input==='string'||input instanceof URL?String(input):input.url,location.href);
  const meth=String(init.method||(typeof input==='object'&&input.method)||'GET').toUpperCase();
  if(u.origin===location.origin&&u.pathname.startsWith('/neon-graphical/')&&!u.pathname.includes('/api/')&&['GET','HEAD'].includes(meth))return real(input,init);
  if(u.origin===legacy&&['/api/reserve-code','/api/session'].includes(u.pathname)){
   const local=new URL(u.pathname+u.search,location.origin);local.searchParams.set('namespace',namespace);
   const options={...init,cache:'no-store',credentials:'omit',redirect:'error'};
   if(u.pathname==='/api/reserve-code'){
    if(meth!=='POST')throw Error('Reservation requires POST');
    local.searchParams.set('requestId',Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join(''));
   }
   if(u.pathname==='/api/session'&&meth==='POST'){
    const b=JSON.parse(options.body||'{}');
    if(!['activate-room','register-participant','guest-call'].includes(b.action))throw Error('Operation unsupported in prototype');
   }
   if(meth==='PUT'){
    const h=new Headers(options.headers||{});
    if(h.has('X-Bridge-Participant-Id')){
     const {state,expectedVersion}=JSON.parse(options.body),entry=state.deals[state.boardIndex].auctionHistory.at(-1);
     if(!entry)throw Error('Guest call missing');
     options.method='POST';options.body=JSON.stringify({action:'guest-call',code:state.roomCode,expectedVersion,patch:{type:'call',boardIndex:state.boardIndex,seat:entry.seat,call:entry.call}});
    }
   }
   const resp=await real(local.href,options);
   root.neonProofApi.push({path:u.pathname,method:options.method||meth,status:resp.status});
   if(u.pathname==='/api/reserve-code'&&[404,405].includes(resp.status))throw Error('Prototype reserve unavailable');
   return resp;
  }
  root.neonProofBlocked.push({host:u.hostname,path:u.pathname,method:meth});
  throw Error('Réseau extérieur interdit dans le prototype local');
 };
 try{navigator.sendBeacon=()=>false;}catch(_){}
})(globalThis);
