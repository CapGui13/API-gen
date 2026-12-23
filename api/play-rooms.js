const crypto = require('node:crypto');
const prefix = 'private-session-';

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

const seats = [['N', 'Nord'], ['S', 'Sud'], ['E', 'Est'], ['W', 'Ouest']];

function visitorId(code) {
    return crypto.createHmac('sha256', process.env.PUSHER_SECRET)
        .update('play-visitor-room:' + code).digest('hex').slice(0, 32);
}

function roomInfo(code, raw, access, includeBoard) {
    let state;
    try { state = JSON.parse(raw)?.state; } catch { /* Older or unreadable snapshot */ }
    const people = Array.isArray(state?.participants) ? state.participants : [];
    const names = new Map(people.filter(p => p && typeof p.name === 'string').map(p => [p.id, p.name]));
    const deal = state?.deals?.[state.boardIndex];
    const assigned = state?.seatAssignment;
    const seated = seats.flatMap(([seat, label]) => {
        const name = names.get(assigned?.[seat]);
        return name ? [label + ' · ' + name] : [];
    });
    const direct = typeof access === 'string' && /^[A-Za-z0-9_-]{43,128}$/.test(access)
        && !access.startsWith('deferred_code_') && /^\d{4}$/.test(code)
        && state?.deferredRoomMode === false && assigned && !Object.values(assigned).includes('PENDING');
    const info = {
        id: visitorId(code),
        code: direct ? code : null,
        detail: state ? [state.deferredRoomMode ? 'Différé' : 'Direct',
            Number.isSafeInteger(deal?.board) ? 'Donne ' + deal.board : '', ...seated].filter(Boolean).join(' · ')
            : 'En attente des détails de partie.'
    };
    if (includeBoard && state?.deferredRoomMode === true) {
        info.board = deal ? {
            dealer: seats.some(([seat]) => seat === deal.dealer) ? deal.dealer : null,
            vulnerable: ['None','NS','EW','Both'].includes(deal.vulnerable) ? deal.vulnerable : null,
            hands: seats.map(([seat, label]) => ({
                seat, label, name: names.get(assigned?.[seat]) || '',
                suits: ['S','H','D','C'].map(suit => {
                    const ranks = deal.hands?.[seat]?.[suit];
                    return typeof ranks === 'string' && /^[AKQJT2-9]{0,13}$/.test(ranks) ? ranks : '';
                })
            })),
            calls: (Array.isArray(deal.auctionHistory) ? deal.auctionHistory : [])
                .filter(c => c && seats.some(([s]) => s === c.seat) && /^(?:[1-7](?:NT|[CDHS])|PASS|XX?)$/.test(c.call))
                .map(c => ({ seat: c.seat, call: c.call }))
        } : null;
    }
    return info;
}

async function roomsFor(codes, includeBoard) {
    const rooms = [];
    for (let i = 0; i < codes.length; i += 4) {
        const batch = codes.slice(i, i + 4);
        const keys = batch.flatMap(code => ['bridge-session:' + code, 'bridge-session-access:' + code]);
        const response = await fetch(process.env.UPSTASH_REDIS_REST_URL, {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + process.env.UPSTASH_REDIS_REST_TOKEN, 'Content-Type': 'application/json' },
            body: JSON.stringify(['MGET', ...keys]), signal: AbortSignal.timeout(3000)
        });
        if (!response.ok) throw new Error('Room details unavailable');
        const { result } = await response.json();
        if (!Array.isArray(result) || result.length !== keys.length) throw new Error('Invalid room details');
        batch.forEach((code, n) => rooms.push(roomInfo(code, result[2*n], result[2*n+1], includeBoard)));
    }
    return rooms;
}

module.exports = async function playRooms(req, res) {
    res.setHeader('Access-Control-Allow-Origin', 'https://capgui13.github.io');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET');
        return res.status(405).end();
    }
    const table = req.query?.table;
    if (table !== undefined && (typeof table !== 'string' || !/^[a-f0-9]{32}$/.test(table))) {
        return res.status(400).json({ error: 'invalid-table' });
    }
    try {
        let codes = await occupiedRooms();
        if (table) {
            codes = codes.filter(code => visitorId(code) === table);
            if (!codes.length) return res.status(404).json({ error: 'table-offline' });
        }
        const rooms = await roomsFor(codes, !!table);
        res.setHeader('Vercel-CDN-Cache-Control', 'public, s-maxage=5');
        return res.status(200).json({ rooms, observedAt: Date.now() });
    } catch {
        return res.status(503).json({ error: 'rooms-unavailable' });
    }
};
