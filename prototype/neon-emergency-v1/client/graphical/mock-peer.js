/* localhost-only test PeerJS facade. Never appropriate for public deployment. */
(function(root){
 'use strict';
 if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(location.origin))throw Error('Local graphical prototype only');
 class Events{
  constructor(){this.events=new Map();}
  on(name,cb){const list=this.events.get(name)||[];list.push(cb);this.events.set(name,list);return this;}
  emit(name,...args){for(const cb of (this.events.get(name)||[]).slice())cb(...args);}
 }
 class Conn extends Events{
  constructor(owner,cid,peer,metadata){super();Object.assign(this,{owner,cid,peer,metadata,open:false});}
  send(data){if(this.open)this.owner.tx({op:'data',cid:this.cid,data});}
  close(){if(this.open)this.owner.tx({op:'close',cid:this.cid});this.closed();}
  closed(){if(this.open){this.open=false;this.emit('close');}}
 }
 class Peer extends Events{
  constructor(id,options){super();if(typeof id!=='string'){options=id;id='fixture-guest-'+crypto.randomUUID();}Object.assign(this,{id,options,destroyed:false,open:false,connections:new Map()});this.start();}
  start(){
   this.socket=new WebSocket('ws://'+location.host+'/mock-signal');
   this.socket.addEventListener('open',()=>this.tx({op:'register',id:this.id}));
   this.socket.addEventListener('message',e=>this.receive(JSON.parse(e.data)));
   this.socket.addEventListener('close',()=>{this.open=false;for(const c of this.connections.values())c.closed();if(!this.destroyed)this.emit('disconnected');});
   this.socket.addEventListener('error',()=>{if(!this.destroyed)this.emit('error',{type:'network',message:'local mock socket'});});
  }
  tx(m){if(this.socket.readyState===WebSocket.OPEN)this.socket.send(JSON.stringify(m));}
  receive(m){if(this.destroyed)return;switch(m.op){
   case 'registered':this.open=true;this.emit('open',this.id);break;
   case 'incoming':{const c=new Conn(this,m.cid,m.from,m.metadata);this.connections.set(m.cid,c);this.emit('connection',c);break;}
   case 'connection-open':{const c=this.connections.get(m.cid);if(c){c.open=true;c.emit('open');}break;}
   case 'data':this.connections.get(m.cid)?.emit('data',m.data);break;
   case 'close':this.connections.get(m.cid)?.closed();this.connections.delete(m.cid);break;
   case 'error':this.emit('error',{type:m.type,message:m.type});break;
  }}
  connect(target,opts){const cid=crypto.randomUUID(),c=new Conn(this,cid,target,opts?.metadata);this.connections.set(cid,c);this.tx({op:'connect',cid,target,metadata:opts?.metadata||{}});return c;}
  reconnect(){if(this.destroyed)return;if(this.socket.readyState===WebSocket.OPEN){this.emit('open',this.id);return;}this.start();}
  destroy(){this.destroyed=true;this.open=false;for(const c of this.connections.values())c.close();this.connections.clear();this.socket.close();}
 }
 root.Peer=Peer;
})(globalThis);
