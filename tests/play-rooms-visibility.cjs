'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const playRooms = require('../api/play-rooms.js');

const code = '1234';
const secret = 'fixture-only-not-a-real-secret';
const id = crypto.createHmac('sha256', secret).update('play-visitor-room:' + code).digest('hex').slice(0,32);
Object.assign(process.env, {
    PUSHER_APP_ID:'fixture', PUSHER_CLUSTER:'fixture', PUSHER_KEY:'fixture', PUSHER_SECRET:secret,
    UPSTASH_REDIS_REST_URL:'https://fixture.invalid/redis', UPSTASH_REDIS_REST_TOKEN:'fixture'
});
const validAccess = 'a'.repeat(43);
const deal = {board:1,dealer:'N',vulnerable:'None',
    hands:{N:{S:'AKQJT98765432'},S:{H:'AKQJT98765432'},E:{D:'AKQJT98765432'},W:{C:'AKQJT98765432'}},
    auctionHistory:[{seat:'N',call:'1NT'}]};
const state = (mode, assignment={N:'n',S:'s',E:'e',W:'w'}) => ({
    deals:[deal],boardIndex:0,deferredRoomMode:mode,seatAssignment:assignment,
    participants:[{id:'n',name:'N fixture'}]});
let requests=0;
async function request({snapshot,access,table=id,method='GET',expected=200,list=false,codes=[code]}) {
    requests=0;
    global.fetch=async (url,options) => {
        requests++;
        if (String(url).startsWith('https://api-fixture.pusher.com/apps/fixture/channels?')) {
            return {ok:true,json:async()=>({channels:Object.fromEntries(codes.map(c=>['private-session-'+c,{}]))})};
        }
        assert.equal(url,'https://fixture.invalid/redis','No network outside fixture');
        assert.equal(options.method,'POST');
        assert.deepEqual(JSON.parse(options.body),['MGET','bridge-session:'+code,'bridge-session-access:'+code]);
        return {ok:true,json:async()=>({result:[snapshot,access]})};
    };
    const headers={};let status,payload;
    const res={setHeader:(k,v)=>headers[k]=v,status(n){status=n;return this;},
        json(v){payload=v;return this;},end(){return this;}};
    await playRooms({method,query:list?{}:{table}},res);
    assert.equal(status,expected);
    assert.equal(headers['Cache-Control'],'no-store');
    if(expected===200){assert.equal(requests,2);assert.equal(payload.rooms.length,1);return payload.rooms[0];}
    assert.equal(requests,expected===404?1:0);
}
(async()=>{
    const cases=[
        ['direct valid',state(false),validAccess,false,code],
        ['direct pending',state(false,{N:'n',S:'PENDING',E:'e',W:'w'}),validAccess,false,null],
        ['direct missing assignment',state(false,null),validAccess,false,null],
        ['direct missing access',state(false),null,false,null],
        ['direct malformed access',state(false),'x',false,null],
        ['direct deferred-prefixed access',state(false),'deferred_code_'+validAccess,false,null],
        ['legacy mode missing',state(undefined),validAccess,false,null],
        ['ambiguous string mode',state('false'),validAccess,false,null],
        ['ambiguous numeric mode',state(1),validAccess,false,null],
        ['deferred visitors',state(true),null,true,null],
        ['deferred pending visitors',state(true,{N:'n',S:'PENDING',E:'e',W:'w'}),validAccess,true,null],
        ['malformed snapshot',null,validAccess,false,null],
    ];
    for(const [name,s,access,board,join] of cases){
        const room=await request({snapshot:s?JSON.stringify({state:s}):'{bad',access});
        assert.equal(room.code,join,name+' join code');
        assert.equal(Object.hasOwn(room,'board'),board,name+' board visibility');
        if(board) {
            assert.equal(room.board.hands.length,4,name+' complete deferred board');
            assert.equal(room.board.hands[0].suits[0],deal.hands.N.S);
            assert.deepEqual(room.board.calls,deal.auctionHistory);
        }
        const list=await request({snapshot:s?JSON.stringify({state:s}):'{bad',access,list:true});
        assert.equal(Object.hasOwn(list,'board'),false,name+' public list never contains board');
        assert.equal(list.code,join,name+' list join code');
        console.log('PASS '+name);
    }
    await request({table:'bad',expected:400});
    await request({method:'POST',expected:405});
    await request({table:'0'.repeat(32),expected:404});
    console.log('PASS invalid table, offline table, method');
})().catch(err=>{console.error(err);process.exitCode=1;});
