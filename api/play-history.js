// Read-only administration endpoint. Historical names and room codes require a
// separate administrator secret, not a room capability or the public admin URL.
const crypto = require('node:crypto');
const { bootstrap, listHistory } = require('../lib/play-history');
function authorized(req) {
    const expected=process.env.PLAY_HISTORY_ADMIN_KEY;
    const value=req.headers['x-play-history-key'];
    if (typeof expected!=='string' || expected.length<24 || typeof value!=='string' || value.length>1024) return false;
    const digest=s=>crypto.createHash('sha256').update(s).digest();
    return crypto.timingSafeEqual(digest(expected),digest(value));
}
module.exports=async function(req,res) {
    const origin=req.headers.origin;
    res.setHeader('Cache-Control','no-store, private, max-age=0');
    res.setHeader('Vary','Origin');
    res.setHeader('X-Robots-Tag','noindex, nofollow');
    if (origin && origin!=='https://capgui13.github.io') return res.status(403).json({error:'origin-not-allowed'});
    if (origin) res.setHeader('Access-Control-Allow-Origin',origin);
    res.setHeader('Access-Control-Allow-Methods','GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers','X-Play-History-Key');
    if (req.method==='OPTIONS') return res.status(204).end();
    if (req.method!=='GET') return res.status(405).json({error:'method-not-allowed'});
    try {
        // Idempotent one-time migration, does not expose any data or counts.
        if (req.query.bootstrap==='1') return res.status(200).json(await bootstrap());
        if (!process.env.PLAY_HISTORY_ADMIN_KEY || process.env.PLAY_HISTORY_ADMIN_KEY.length<24)
            return res.status(503).json({error:'history-key-not-configured'});
        if (!authorized(req)) return res.status(401).json({error:'history-auth-required'});
        const offset=Number(req.query.offset||0);
        if (!Number.isSafeInteger(offset)||offset<0||offset>100000) return res.status(400).json({error:'invalid-offset'});
        return res.status(200).json(await listHistory(offset));
    } catch (e) {
        console.warn('[play-history] operation failed');
        return res.status(503).json({error:'history-unavailable'});
    }
};
