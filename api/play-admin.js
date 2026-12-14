const crypto = require('node:crypto');

// Verifier for the dedicated random read-only credential. Rotate without changing
// code by setting PLAY_ADMIN_KEY_SHA256 to the SHA-256 digest of a new random key.
const keyDigest = process.env.PLAY_ADMIN_KEY_SHA256 ?? '50def742ccffc808020be5e61d56fc5f0bfb14b053c98fe08552ff2602e5ec90';
const prefix = 'private-session-';

function authorized(header) {
    if (typeof header !== 'string' || !header.startsWith('Basic ') || !/^[a-f0-9]{64}$/.test(keyDigest)) return false;
    const value = Buffer.from(header.slice(6), 'base64').toString('utf8');
    if (!value.startsWith('admin:')) return false;
    const hash = crypto.createHash('sha256').update(value.slice(6)).digest();
    return crypto.timingSafeEqual(hash, Buffer.from(keyDigest, 'hex'));
}

async function occupiedRooms() {
    const { PUSHER_APP_ID, PUSHER_CLUSTER, PUSHER_KEY, PUSHER_SECRET } = process.env;
    const path = `/apps/${PUSHER_APP_ID}/channels`;
    const query = new URLSearchParams({
        auth_key: PUSHER_KEY,
        auth_timestamp: String(Math.floor(Date.now() / 1000)),
        auth_version: '1.0',
        filter_by_prefix: prefix
    });
    const signature = crypto.createHmac('sha256', PUSHER_SECRET)
        .update(`GET\n${path}\n${query}`).digest('hex');
    query.set('auth_signature', signature);
    const response = await fetch(`https://api-${PUSHER_CLUSTER}.pusher.com${path}?${query}`, {
        signal: AbortSignal.timeout(6000)
    });
    if (!response.ok) throw new Error('Presence unavailable');
    const { channels } = await response.json();
    if (!channels || typeof channels !== 'object' || Array.isArray(channels)) throw new Error('Invalid presence response');
    return Object.keys(channels).filter(name => /^private-session-[A-Z0-9]{3,12}$/.test(name))
        .map(name => name.slice(prefix.length)).sort();
}

function escapeText(text) {
    return String(text).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
}

function roomDetail(raw) {
    if (!raw) return 'En attente des détails de partie.';
    const { state } = JSON.parse(raw);
    if (!state || !Array.isArray(state.deals) || !state.deals.length) return 'En attente des détails de partie.';
    const names = new Map((state.participants || []).map(p => [p.id, p.name]));
    const seats = [['N', 'Nord'], ['S', 'Sud'], ['E', 'Est'], ['W', 'Ouest']];
    const seated = seats.flatMap(([seat, label]) => {
        const name = names.get(state.seatAssignment?.[seat]);
        return typeof name === 'string' && name ? [`${label} · ${escapeText(name)}`] : [];
    });
    const board = state.deals[state.boardIndex]?.board;
    const mode = state.deferredRoomMode ? 'Différé' : 'Direct';
    return [mode, Number.isSafeInteger(board) ? `Donne ${board}` : '', ...seated].filter(Boolean).join(' &nbsp;·&nbsp; ');
}

async function detailsFor(codes) {
    const details = [];
    // The snapshots can be large. Read only rooms already reported occupied,
    // a few at a time, and retain only their display summaries.
    for (let i = 0; i < codes.length; i += 4) {
        const batch = codes.slice(i, i + 4);
        try {
            const response = await fetch(process.env.UPSTASH_REDIS_REST_URL, {
                method: 'POST',
                headers: { Authorization: `Bearer ${process.env.UPSTASH_REDIS_REST_TOKEN}`, 'Content-Type': 'application/json' },
                body: JSON.stringify(['MGET', ...batch.map(code => 'bridge-session:' + code)]),
                signal: AbortSignal.timeout(3000)
            });
            if (!response.ok) break;
            const { result } = await response.json();
            if (!Array.isArray(result) || result.length !== batch.length) break;
            for (const raw of result) {
                try { details.push(roomDetail(raw)); }
                catch { details.push('Détails indisponibles.'); }
            }
        } catch { break; }
    }
    return details;
}

function page(content) {
    return `<!doctype html><html lang="fr"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Salles connectées · PLAY</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f6f7f3;color:#193b31;font:1rem/1.5 system-ui,sans-serif}
main{max-width:48rem;margin:auto;padding:clamp(1.2rem,4vw,3rem)}header{display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap}
h1{font-size:clamp(1.65rem,5vw,2.4rem);line-height:1.15;margin:.3rem 0}h2{font-size:1.2rem;margin:0}
header p,article p{margin:.35rem 0}article{padding:1rem 1.2rem;background:white;border:1px solid #c7d7cf;border-radius:.65rem;margin:.75rem 0;overflow-wrap:anywhere}
a{display:inline-block;background:#205342;color:white;text-decoration:none;padding:.55rem 1rem;border-radius:.4rem}small{color:#405f53}
</style></head><body><main><header><div><small>PLAY · Administration</small><h1>Salles connectées</h1></div>
<a href="/api/play-admin">Actualiser</a></header>${content}</main></body></html>`;
}

module.exports = async function playAdmin(req, res) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Vary', 'Authorization');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    // Only the production alias may accept the admin credential.
    if (process.env.VERCEL && req.headers.host !== 'api-gen-beta.vercel.app') return res.status(404).end();
    if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET');
        return res.status(405).end();
    }
    if (!authorized(req.headers.authorization)) {
        res.setHeader('WWW-Authenticate', 'Basic realm="PLAY admin", charset="UTF-8"');
        return res.status(401).send('Accès administrateur requis.');
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    try {
        const codes = await occupiedRooms();
        const details = await detailsFor(codes);
        const time = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', timeStyle: 'medium' }).format(new Date());
        const summary = codes.length === 0 ? 'Aucune salle connectée détectée.' :
            codes.length === 1 ? '1 salle connectée.' : `${codes.length} salles connectées.`;
        const cards = codes.map((code, i) => {
            const join = /^\d{4}$/.test(code)
                ? `<a href="https://capgui13.github.io/play/?room=${code}" target="_blank" rel="noopener noreferrer" aria-label="Entrer dans la salle ${code}">Entrer dans la salle</a>`
                : '';
            return `<article><h2>Salle ${code}</h2><p>${details[i] ?? 'Détails indisponibles.'}</p>${join}</article>`;
        }).join('');
        return res.status(200).send(page(`<p>${summary} Relevé à ${time} (Paris).</p>${cards}
<small>Une salle apparaît dès qu’un appareil est connecté au relais temps réel. Les sièges et la donne proviennent de la dernière sauvegarde de la table.</small>`));
    } catch {
        return res.status(503).send(page('<p>Le service de présence est momentanément indisponible.</p>'));
    }
};
