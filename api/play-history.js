// Public, read-only usage statistics. No room access credentials or private game data.
const crypto = require('node:crypto');
const { bootstrap, listHistory } = require('../lib/play-history');
function publicRoom(room) {
    // Deferred rooms may be joined by code alone. Never publish that access path
    // through the historical archive, including the code embedded in its internal ID.
    const id=crypto.createHmac('sha256',process.env.UPSTASH_REDIS_REST_TOKEN)
        .update('play-public-history:'+room.id).digest('hex');
    return {...room,id,code:room.mode==='deferred'?'D-'+id.slice(0,8).toUpperCase():room.code};
}
module.exports=async function(req,res) {
    const origin=req.headers.origin;
    res.setHeader('Cache-Control','no-store, private, max-age=0');
    res.setHeader('Vary','Origin');
    res.setHeader('X-Robots-Tag','noindex, nofollow');
    if (origin && origin!=='https://capgui13.github.io') return res.status(403).json({error:'origin-not-allowed'});
    if (origin) res.setHeader('Access-Control-Allow-Origin',origin);
    res.setHeader('Access-Control-Allow-Methods','GET, OPTIONS');
    if (req.method==='OPTIONS') return res.status(204).end();
    if (req.method!=='GET') return res.status(405).json({error:'method-not-allowed'});
    const operation=req.query.bootstrap==='1'?'bootstrap':'list';
    try {
        // Idempotent one-time migration, does not expose any data or counts.
        if (req.query.bootstrap==='1') return res.status(200).json(await bootstrap());
        const offset=Number(req.query.offset||0);
        if (!Number.isSafeInteger(offset)||offset<0||offset>100000) return res.status(400).json({error:'invalid-offset'});
        const result=await listHistory(offset);
        return res.status(200).json({...result,rooms:result.rooms.map(publicRoom)});
    } catch (e) {
        // Diagnostic minimal, no credentials, room IDs, data or raw exception.
        console.warn('[play-history] '+operation+' failed: '+(e?.name==='TimeoutError'||e?.name==='AbortError'?'timeout':'upstream-or-invalid-response'));
        res.setHeader('Retry-After','2');
        return res.status(503).json({error:'history-unavailable'});
    }
};
