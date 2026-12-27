'use strict';
// Offline contingency prototype. No routes, cloud credentials, external calls,
// Redis access, Pusher events, TURN issuance, or arbitrary SQL from the client.
const crypto=require('node:crypto'),{isDeepStrictEqual}=require('node:util');
const NS=new Set(['neon-normal-v1','neon-beta-v1']),SEATS=['N','E','S','W'],SUITS=['S','H','D','C'],RANKS='AKQJT98765432';
const TTL={reserve:120_000,active:6*3600_000,session:60*86400_000},LIMIT=512*1024;
const B64=/^[A-Za-z0-9_-]{24,128}$/,PID=/^p_[A-Za-z0-9_-]{24,96}$/,SECRET=/^s_[A-Za-z0-9_-]{32,160}$/,RID=/^[A-Za-z0-9_-]{16,96}$/;
class StoreError extends Error{constructor(status,code,current){super(code);this.status=status;this.code=code;if(current!==undefined)this.current=current;}}
const bad=(status,code,current)=>{throw new StoreError(status,code,current);};
const hash=v=>crypto.createHash('sha256').update(v).digest('hex');
const token=()=>crypto.randomBytes(32).toString('base64url');
const check=(n,c)=>{if(!NS.has(n))bad(400,'namespace-required');if(c!==undefined&&(typeof c!=='string'||!/^[1-9]\d{3}$/.test(c)))bad(400,'invalid-code');};
const sec=(a,b)=>{if(typeof a!=='string'||!(B64.test(a)||SECRET.test(a))||typeof b!=='string')return false;const x=Buffer.from(hash(a),'hex'),y=Buffer.from(b,'hex');return x.length===y.length&&crypto.timingSafeEqual(x,y);};
function isAuctionOver(h){if(h.length<4||!h.slice(-3).every(x=>x.call==='PASS'))return false;return h.some(x=>/^[1-7]/.test(x.call))||h.slice(-4).every(x=>x.call==='PASS');}
const contractRank=c=>{const m=/^([1-7])(C|D|H|S|NT)$/.exec(c);return m?(Number(m[1])-1)*5+['C','D','H','S','NT'].indexOf(m[2]):-1;};
const partnership=s=>SEATS.indexOf(s)%2;
function legal(h,call,seat){if(isAuctionOver(h))return false;if(call==='PASS')return true;const r=contractRank(call),previous=[...h].reverse().find(e=>contractRank(e.call)>=0),nonpass=[...h].reverse().find(e=>e.call!=='PASS');if(r>=0)return !previous||r>contractRank(previous.call);if(call==='X')return !!nonpass&&contractRank(nonpass.call)>=0&&partnership(nonpass.seat)!==partnership(seat);if(call==='XX')return !!previous&&nonpass?.call==='X'&&partnership(previous.seat)===partnership(seat);return false;}
const turn=(dealer,h)=>SEATS[(SEATS.indexOf(dealer)+h.length)%4];
function validDeal(d){
 if(!d||!SEATS.includes(d.dealer)||!['None','NS','EW','Both','All'].includes(d.vulnerable)||!Number.isInteger(Number(d.board))||Number(d.board)<1||!d.hands)return false;
 let cards=new Set();for(const seat of SEATS){let count=0;if(!d.hands[seat])return false;for(const suit of SUITS){let v=d.hands[seat][suit];if(typeof v!=='string')return false;for(const rank of v){if(!RANKS.includes(rank)||cards.has(suit+rank))return false;cards.add(suit+rank);count++;}}if(count!==13)return false;}if(cards.size!==52)return false;
 let h=d.auctionHistory||[];if(!Array.isArray(h)||h.length>128)return false;const prefix=[];for(const e of h){if(!e||e.seat!==turn(d.dealer,prefix)||typeof e.call!=='string'||!legal(prefix,e.call,e.seat)||Object.keys(e).some(k=>!['seat','call','explanation'].includes(k))||('explanation' in e&&(typeof e.explanation!=='string'||e.explanation.length>2000)))return false;prefix.push(e);}return true;
}
function rejectSecretAndUnsafeKeys(q){const stack=[q],blocked=new Set(['accessKey','hostWriteKey','reconnectSecret','sessionAccessKey','__proto__','constructor','prototype']);while(stack.length){const v=stack.pop();if(!v||typeof v!=='object')continue;for(const [k,x] of Object.entries(v)){if(blocked.has(k))bad(400,'secret-or-unsafe-key-in-state');if(x&&typeof x==='object')stack.push(x);}}}
function snapshot(state,code){
 let raw;try{raw=JSON.stringify(state);}catch(_){bad(400,'invalid-state');}if(typeof raw!=='string'||Buffer.byteLength(raw)>LIMIT)bad(413,'state-too-large');
 const q=JSON.parse(raw);if(!q||q.roomCode!==code||q.deferredRoomMode===true||!Array.isArray(q.deals)||q.deals.length<1||q.deals.length>1000||!Number.isInteger(q.boardIndex)||q.boardIndex<0||q.boardIndex>=q.deals.length||!q.deals.every(validDeal)||!q.seatAssignment||!Array.isArray(q.participants))bad(400,'invalid-live-state');
 let ids=new Set();for(const p of q.participants){if(!p||(p.id!=='host'&&!PID.test(p.id))||ids.has(p.id)||typeof p.name!=='string'||!p.name.trim()||p.name.length>40||Object.hasOwn(p,'reconnectSecret')||Object.hasOwn(p,'accessKey')||Object.hasOwn(p,'hostWriteKey'))bad(400,'invalid-participants');ids.add(p.id);}if(!ids.has('host'))bad(400,'host-required');
 for(const seat of SEATS)if(q.seatAssignment[seat]!==null&&!ids.has(q.seatAssignment[seat]))bad(400,'invalid-seat-assignment');
 if(Object.hasOwn(q,'accessKey')||Object.hasOwn(q,'hostWriteKey')||Object.hasOwn(q,'reconnectSecret'))bad(400,'secret-in-state');rejectSecretAndUnsafeKeys(q);
 return q;
}
const payload=r=>({version:r.version,updatedAt:new Date(r.updated_at).getTime(),state:r.state});
// V19 emits a new local savedAt for every serialization. Treat it as metadata,
// not a business mutation, without altering the stored snapshot of a genuine write.
const sameStateIgnoringSavedAt=(a,b)=>{if(!a||!b)return false;const {savedAt:_a,...x}=a,{savedAt:_b,...y}=b;return isDeepStrictEqual(x,y);};
function createEmergencyStore({pool,replayKey,clock=()=>Date.now(),randomCode=()=>String(crypto.randomInt(1000,10000)),clientLimit=20,globalLimit=300}={}){
 if(!pool||typeof pool.connect!=='function'||!Buffer.isBuffer(replayKey)||replayKey.length!==32)throw Error('isolated DB pool and 32-byte replay key required');
 const schema='play_emergency_v1',derive=label=>Buffer.from(crypto.hkdfSync('sha256',replayKey,Buffer.from('play-neon-emergency-v1'),Buffer.from(label),32)),cipherKey=derive('reservation-replay-aes'),subjectKey=derive('trusted-subject-hmac'),subjectHash=v=>crypto.createHmac('sha256',subjectKey).update(v).digest('hex');
 function seal(x,aad){const iv=crypto.randomBytes(12),c=crypto.createCipheriv('aes-256-gcm',cipherKey,iv);c.setAAD(Buffer.from(aad));return Buffer.concat([iv,c.update(JSON.stringify(x)),c.final(),c.getAuthTag()]).toString('base64url');}
 function unseal(s,aad){const b=Buffer.from(s,'base64url'),d=crypto.createDecipheriv('aes-256-gcm',cipherKey,b.subarray(0,12));d.setAAD(Buffer.from(aad));d.setAuthTag(b.subarray(-16));return JSON.parse(Buffer.concat([d.update(b.subarray(12,-16)),d.final()]).toString());}
 async function tx(fn){const c=await pool.connect();try{await c.query('BEGIN');await c.query("SET LOCAL statement_timeout = '5000ms'");await c.query("SET LOCAL lock_timeout = '3000ms'");const out=await fn(c);await c.query('COMMIT');return out;}catch(e){try{await c.query('ROLLBACK');}catch(_){}throw e;}finally{c.release();}}
 const currentTime=()=>new Date(clock()),after=(date,ms)=>new Date(date.getTime()+ms);
 async function lockSlot(c,n,code,now,auth,forWrite=true){
  if(!auth?.accessKey)bad(401,'room-access-required');
  // Slot lock serializes host/guest/activation, and retained expired rooms cannot be mutated.
  const r=(await c.query(`SELECT r.* FROM ${schema}.slots s JOIN ${schema}.rooms r ON r.id=s.room_id WHERE s.namespace=$1 AND s.code=$2${forWrite?' FOR UPDATE OF s,r':''}`,[n,code])).rows[0];
  if(!r||new Date(r.expires_at)<=now||!sec(auth?.accessKey,r.access_hash))bad(403,'room-access-invalid');
  return r;
 }
 function hostAuth(r,auth){if(!sec(auth?.hostWriteKey,r.host_hash))bad(403,'host-write-invalid');}
 async function reserve(n,{subject,requestId}){
  check(n);if(typeof subject!=='string'||subject.length<1||subject.length>512||typeof requestId!=='string'||!RID.test(requestId))bad(400,'invalid-reservation-request');
  // subject must be supplied by a trusted server adapter; never accept caller body IP/subject.
  const sh=subjectHash(subject),aad=n+':'+sh+':'+requestId;
  return tx(async c=>{
   const now=currentTime(),bucket=Math.floor(now.getTime()/60000);
   // Exact retries share one advisory lock. Hash collisions only serialize distinct requests.
   await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[aad]);
   const old=(await c.query(`SELECT encrypted_response,expires_at FROM ${schema}.request_replays WHERE namespace=$1 AND subject_hash=$2 AND request_id=$3`,[n,sh,requestId])).rows[0];
   if(old&&new Date(old.expires_at)>now)return unseal(old.encrypted_response,aad);
   for(const [sub,lim] of [['GLOBAL',globalLimit],[sh,clientLimit]]){
    const v=await c.query(`INSERT INTO ${schema}.rate_buckets(namespace,subject_hash,minute_bucket,count) VALUES($1,$2,$3,1) ON CONFLICT(namespace,subject_hash,minute_bucket) DO UPDATE SET count=${schema}.rate_buckets.count+1 WHERE ${schema}.rate_buckets.count<$4 RETURNING count`,[n,sub,bucket,lim]);if(!v.rowCount)bad(429,'reservation-rate-limit');
   }
   for(let i=0;i<64;i++){
    const code=String(randomCode());check(n,code);
    // One scoped lock per code. No second blocking lock in a retry loop, avoiding cyclic deadlocks.
    const got=(await c.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS got',['reserve-slot:'+n+':'+code])).rows[0].got;if(!got)continue;
    const existing=(await c.query(`SELECT r.expires_at FROM ${schema}.slots s JOIN ${schema}.rooms r ON r.id=s.room_id WHERE s.namespace=$1 AND s.code=$2 FOR UPDATE OF s,r`,[n,code])).rows[0];if(existing&&new Date(existing.expires_at)>now)continue;
    const accessKey=token(),hostWriteKey=token(),id=crypto.randomUUID(),expires=after(now,TTL.reserve);
    await c.query(`INSERT INTO ${schema}.rooms(id,namespace,code,access_hash,host_hash,status,created_at,updated_at,expires_at) VALUES($1,$2,$3,$4,$5,'reserved',$6,$6,$7)`,[id,n,code,hash(accessKey),hash(hostWriteKey),now,expires]);
    await c.query(`INSERT INTO ${schema}.slots(namespace,code,room_id) VALUES($1,$2,$3) ON CONFLICT(namespace,code) DO UPDATE SET room_id=excluded.room_id`,[n,code,id]);
    const result={namespace:n,code,roomId:id,accessKey,hostWriteKey,reservationTtlSeconds:120};
    await c.query(`INSERT INTO ${schema}.request_replays(namespace,subject_hash,request_id,encrypted_response,expires_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(namespace,subject_hash,request_id) DO UPDATE SET encrypted_response=excluded.encrypted_response,expires_at=excluded.expires_at`,[n,sh,requestId,seal(result,aad),expires]);return result;
   }bad(503,'room-code-capacity-or-collision');
  });
 }
 async function activate(n,code,auth){check(n,code);return tx(async c=>{const now=currentTime(),r=await lockSlot(c,n,code,now,auth);hostAuth(r,auth);if(r.status==='reserved'){const exp=after(now,TTL.active);await c.query(`UPDATE ${schema}.rooms SET status='active',expires_at=$2 WHERE id=$1`,[r.id,exp]);await c.query(`UPDATE ${schema}.participants SET expires_at=$2 WHERE room_id=$1`,[r.id,exp]);}return {active:true,namespace:n,code};});}
 async function get(n,code,auth){check(n,code);return tx(async c=>{const r=await lockSlot(c,n,code,currentTime(),auth,false);if(r.status!=='started')bad(404,'session-not-started');return payload(r);});}
 async function register(n,code,auth,{participantId,reconnectSecret}){check(n,code);if(typeof participantId!=='string'||typeof reconnectSecret!=='string'||!PID.test(participantId)||!SECRET.test(reconnectSecret))bad(400,'participant-invalid');return tx(async c=>{const now=currentTime(),r=await lockSlot(c,n,code,now,auth);hostAuth(r,auth);const h=hash(reconnectSecret),existing=(await c.query(`SELECT reconnect_hash,expires_at FROM ${schema}.participants WHERE room_id=$1 AND participant_id=$2`,[r.id,participantId])).rows[0];if(existing&&!sec(reconnectSecret,existing.reconnect_hash))bad(409,'participant-secret-already-bound');if(!existing)await c.query(`INSERT INTO ${schema}.participants(room_id,participant_id,reconnect_hash,expires_at) VALUES($1,$2,$3,$4)`,[r.id,participantId,h,r.expires_at]);return {registered:true};});}
 async function write(c,r,state,now){const v=r.version+1;const changed=(await c.query(`UPDATE ${schema}.rooms SET status='started',state=$2::jsonb,version=$3,updated_at=$4,expires_at=$5 WHERE id=$1 AND version=$6 RETURNING *`,[r.id,JSON.stringify(state),v,now,after(now,TTL.session),r.version])).rows[0];if(!changed)bad(409,'version-conflict');await c.query(`UPDATE ${schema}.participants SET expires_at=$2 WHERE room_id=$1`,[r.id,changed.expires_at]);return payload(changed);}
 function expect(r,v){if(!Number.isInteger(v)||v<0)bad(400,'expected-version-required');if(v!==r.version)bad(409,'version-conflict',payload(r));}
 async function putHost(n,code,auth,{state,expectedVersion}){check(n,code);const q=snapshot(state,code);return tx(async c=>{const now=currentTime(),r=await lockSlot(c,n,code,now,auth);hostAuth(r,auth);expect(r,expectedVersion);
  const guests=[...new Set(SEATS.map(s=>q.seatAssignment[s]).filter(s=>s&&s!=='host'))];for(const g of guests){const registered=await c.query(`SELECT 1 FROM ${schema}.participants WHERE room_id=$1 AND participant_id=$2 AND expires_at>$3`,[r.id,g,now]);if(!registered.rowCount)bad(403,'unregistered-assigned-participant');}
  if(r.state&&sameStateIgnoringSavedAt(r.state,q))return {...payload(r),unchanged:true};return write(c,r,q,now);});}
 async function patchGuest(n,code,auth,{expectedVersion,patch}){check(n,code);if(typeof auth?.participantId!=='string'||typeof auth?.reconnectSecret!=='string'||!PID.test(auth.participantId)||!SECRET.test(auth.reconnectSecret))bad(403,'participant-auth-required');return tx(async c=>{const now=currentTime(),r=await lockSlot(c,n,code,now,auth);const person=(await c.query(`SELECT reconnect_hash FROM ${schema}.participants WHERE room_id=$1 AND participant_id=$2 AND expires_at>$3`,[r.id,auth.participantId,now])).rows[0];if(!person||!sec(auth.reconnectSecret,person.reconnect_hash))bad(403,'participant-auth-invalid');if(r.status!=='started')bad(404,'session-not-started');expect(r,expectedVersion);
  // Deliberately narrow live contingency: only one legal call, on current board,
  // by a registered actor seated in the expected position. No guest state snapshot,
  // arbitrary profile/seat/cards/history rewrite, no robot decision or deferred mode.
  if(!patch||patch.type!=='call'||Object.keys(patch).some(k=>!['type','boardIndex','seat','call'].includes(k))||!Number.isInteger(patch.boardIndex)||patch.boardIndex!==r.state.boardIndex||typeof patch.call!=='string')bad(400,'invalid-guest-patch');
  const q=JSON.parse(JSON.stringify(r.state)),d=q.deals[q.boardIndex],h=d.auctionHistory||(d.auctionHistory=[]),seat=turn(d.dealer,h);if(patch.seat!==seat||q.seatAssignment[seat]!==auth.participantId)bad(403,'guest-seat-or-turn-forbidden');if(!legal(h,patch.call,seat))bad(400,'guest-call-illegal');h.push({seat,call:patch.call});return write(c,r,snapshot(q,code),now);
 });}
 return {reserve,activate,get,register,putHost,patchGuest};
}
module.exports={createEmergencyStore,StoreError,_test:{legal,snapshot,turn,isAuctionOver,TTL}};
