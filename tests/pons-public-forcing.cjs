const fs=require('fs'),vm=require('vm'),assert=require('assert/strict'),crypto=require('crypto'),Module=require('module');
// Run from the repository root: node --expose-internals tests/pons-public-forcing.cjs
const mode=fs.existsSync('pons/pons-critic.js')?'live':'deferred';
const baseCritic=process.env.PONS_TEST_BASE_CRITIC;
const variant=baseCritic?'base':'candidate', b=!baseCritic;
const P=mode==='live'?'pons/':'lib/pons/';
const critic=P+'pons-critic.js';
const code=p=>fs.readFileSync(baseCritic && p===critic ? baseCritic : p,'utf8');
const input=new Proxy({}, {get:(_,p)=> p.endsWith('.wasm') ? fs.readFileSync(p).toString('base64') : code(p)});
const sha=s=>crypto.createHash('sha1').update('blob '+Buffer.byteLength(s)+'\0').update(s).digest('hex');
console.log(mode,variant,'critic',sha(code(critic)));
const order=['N','E','S','W'], suits=['S','H','D','C'];
function deal(id,dealer,strings) {const hands={}; order.forEach((seat,i)=>hands[seat]=Object.fromEntries(strings[i].split('.').map((v,j)=>[suits[j],v]))); return {id,boardNum:id,board:id,dealer,vulnerability:'None',vul:'None',hands};}
const d=deal(1,'W',['Q76.K8.AK754.T75','KT82.T963.QJT.84','A53.A542.6.AKQ62','J94.QJ7.9832.J93']);
const sym=deal(2,'W',['Q76.K8.T75.AK754','KT82.T963.84.QJT','A53.A542.AKQ62.6','J94.QJ7.J93.9832']);
// The hidden cards are deliberately reassigned without changing the opener's
// own hand or the public history (the human's actual cards cannot authorize a forcing bid).
const hidden=deal(3,'W',['Q76.K8.AK754.T75','A53.A542.6.AKQ62','KT82.T963.QJT.84','J94.QJ7.9832.J93']);
const hist=(d,seq)=>seq.split(' ').map((call,i)=>({seat:order[(order.indexOf(d.dealer)+i)%4],call:call==='P'?'PASS':call}));
const cases=[
 ['D1-human',d,'P 1D P 1H P 1NT P 3C P',false],
 ['D1-robot',d,'P 1D P 1H P 1NT P 3C P',true],
 ['D1-reload',d,'P 1D P 1H P 1NT P 3C P',false],
 ['D1-hidden',hidden,'P 1D P 1H P 1NT P 3C P',false],
 ['symmetric',sym,'P 1C P 1H P 1NT P 3D P',false],
 ['weak-STOP',d,'P 1D P 1H P 1NT P 2H P',false],
 ['repeat-opening',d,'P 1D P 1H P 1NT P 3D P',false],
 ['competition',d,'P 1D P 1H P 1NT 2S 3C P',false],
 ['spade-major-control',d,'P 1D P 1S P 1NT P 3C P',false]
];
function expectedCall(name,b){return ['D1-human','D1-reload','D1-hidden','symmetric'].includes(name)?(b?'3NT':'PASS'):['D1-robot','competition'].includes(name)?'3NT':name==='spade-major-control'?'4S':'PASS';}
async function live(){
const c={location:{href:'https://fixture.invalid/index.html'},document:{getElementById:()=>null,currentScript:{src:'https://fixture.invalid/pons/pons-wasm-runtime.js'}},Buffer,console,URL,Response,WebAssembly,TextEncoder,TextDecoder,performance,setTimeout,clearTimeout,atob,btoa,fetch:async u=>{assert.match(String(u),/pons_wasm_bg\.wasm/);return new Response(Buffer.from(input[P+'pons_wasm_bg.wasm'],'base64'),{headers:{'Content-Type':'application/wasm'}})}};
c.window=c;c.globalThis=c;vm.createContext(c);
c.BRIDGE_CANONICAL_RULES_V1=JSON.parse(input[P+'canonical-rules-v1.json']);
for(const p of ['bidding-rules.js',P+'bridge-engine-v1-browser.js',P+'fiches-engine-v1-app.js',P+'pons-semantic.js',critic,P+'pons-wasm-runtime.js'])vm.runInContext(code(p),c,{filename:p});
await c.PONS_WASM_RUNTIME_READY;
vm.runInContext(code(P+'pons-engine.js'),c,{filename:P+'pons-engine.js'}); await c.PonsEngine.ready;assert.equal(c.PonsEngine.loaded,true);
for(const [name,d,seq,robot] of cases){
 c.PonsSemanticLedger.clear();
 const h=hist(d,seq);
 if(robot){const r=await c.PonsEngine.decideRobotCallForApp('S',d,h.slice(0,-2),[]);assert.equal(r.call,'3C');}
 const r=await c.PonsEngine.decideRobotCallForApp('N',d,h,[]);
 const ledger=c.PonsSemanticLedger.report(d);
 const expected=expectedCall(name,b);assert.equal(r.call,expected,name);console.log(JSON.stringify({name,call:r.call,source:ledger.entries.at(-1)?.semantic?.source,explanation:r.explanation}));
}
}
async function deferred(){
const acorn=require('internal/deps/acorn/acorn/dist/acorn');
const source=input['api/session.js'];
const names=['partnershipOf','currentTurnSeatServer','parseContractCall','isAuctionOverServer','lastNonPass','lastContract','isServerCallLegal'];
const ast=acorn.parse(source,{ecmaVersion:'latest',sourceType:'script'});
const functions=ast.body.filter(n=>n.type==='FunctionDeclaration'&&names.includes(n.id.name)).map(n=>source.slice(n.start,n.end));
assert.equal(functions.length,names.length);
const c={};vm.createContext(c);vm.runInContext("const SEATS=['N','E','S','W'];\n"+functions.join('\n')+"\nObject.assign(globalThis,{currentTurnSeatServer,isServerCallLegal,isAuctionOverServer});",c);
const old=Module._load,cache={};
Module._load=function(request,parent,isMain){if(request.startsWith('./pons/')){
 const p='lib/'+request.slice(2);
 if(!cache[p]){const m=new Module(p,module);m.filename=p; m._compile(code(p),p);cache[p]=m.exports;}return cache[p];
 }return old.apply(this,arguments);};
const m=new Module('lib/pons-server.js',module);m.filename='lib/pons-server.js'; m._compile(code('lib/pons-server.js'),m.filename);
for(const [name,d,seq,robot] of cases){
 const h=hist(d,seq),copy=JSON.stringify(h);
 const r=await m.exports.advanceRobotAuction({deal:d,history:h,seatAssignment:{N:null,E:'fixture-east',S:robot?null:'fixture-south',W:'fixture-west'},currentTurnSeat:c.currentTurnSeatServer,isCallLegal:c.isServerCallLegal,isAuctionOver:c.isAuctionOverServer});
 assert.equal(JSON.stringify(h),copy);assert.equal(r.added,1);
 assert.equal(r.history.at(-1).call,expectedCall(name,b),name);console.log(JSON.stringify({name,call:r.history.at(-1).call,explanation:r.history.at(-1).explanation}));
}
}
(mode==='live'?live():deferred()).catch(e=>{console.error(e);process.exitCode=1;});

