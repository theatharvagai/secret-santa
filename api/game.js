import { Redis } from '@upstash/redis';
import { createHash, randomInt } from 'node:crypto';

const redis = new Redis({
  url: process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN,
  automaticDeserialization: false,
});

const K = { phase: 'ss:phase', host: 'ss:host', players: 'ss:players', chits: 'ss:chits', lock: 'ss:lock' };

// A player's id is a hash of their secret token: the token never leaves their phone,
// and nobody can work back from the public id to the token.
const idOf = (t) => (typeof t === 'string' && /^[a-f0-9]{64}$/.test(t)
  ? createHash('sha256').update(t).digest('hex').slice(0, 20) : null);

const parse = (s) => { try { return typeof s === 'string' ? JSON.parse(s) : s; } catch { return null; } };

async function loadPlayers() {
  const raw = (await redis.hgetall(K.players)) || {};
  return Object.entries(raw)
    .map(([id, v]) => ({ id, ...parse(v) }))
    .filter((p) => p.name)
    .sort((a, b) => a.at - b.at);
}

// Uniform random derangement: nobody draws their own name.
function derange(n) {
  let p;
  do {
    p = [...Array(n).keys()];
    for (let i = n - 1; i > 0; i--) { const j = randomInt(i + 1); [p[i], p[j]] = [p[j], p[i]]; }
  } while (p.some((v, i) => v === i));
  return p;
}

const fail = (res, code, error) => res.status(code).json({ error });

// Returns a clean name, or throws a 4xx if it's empty or already taken by someone else.
async function checkName(name, ownerId) {
  const clean = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 24);
  if (!clean) throw Object.assign(new Error('Enter a name'), { code: 400 });
  const players = await loadPlayers();
  if (players.some((p) => p.id !== ownerId && p.name.toLowerCase() === clean.toLowerCase())) {
    throw Object.assign(new Error(`"${clean}" is taken. Add an initial.`), { code: 409 });
  }
  return { clean, prev: players.find((p) => p.id === ownerId) };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET') return res.json(await state(idOf(req.query.t)));
    if (req.method !== 'POST') return fail(res, 405, 'Method not allowed');

    const { action, t, name, id: target } = req.body || {};
    const me = idOf(t);
    if (!me) return fail(res, 400, 'Missing player token');

    const [phase, host] = await Promise.all([redis.get(K.phase), redis.get(K.host)]);
    const ph = phase || 'join';
    const isHost = host === me;
    const needHost = () => { if (!isHost) throw Object.assign(new Error('Only the host can do that'), { code: 403 }); };

    switch (action) {
      case 'claimHost': {
        if (!(await redis.set(K.host, me, { nx: true })) && !isHost) return fail(res, 409, 'This game already has a host');
        break;
      }
      case 'join': {
        if (ph !== 'join') return fail(res, 409, 'The box is closed for this round');
        const { clean, prev } = await checkName(name, me);
        if (!prev && (await redis.get(K.lock))) return fail(res, 423, 'The host has locked the box');
        await redis.hset(K.players, { [me]: JSON.stringify({ name: clean, opened: false, at: prev?.at || Date.now() }) });
        break;
      }
      case 'add': {
        // Host adds someone directly. The host's phone makes the invitee's token and shares it as a link.
        needHost();
        if (ph !== 'join') return fail(res, 409, 'The box is closed for this round');
        const pid = idOf(req.body.k);
        if (!pid) return fail(res, 400, 'Bad invite');
        const { clean } = await checkName(name, pid);
        await redis.hset(K.players, { [pid]: JSON.stringify({ name: clean, opened: false, at: Date.now(), invited: true }) });
        break;
      }
      case 'lock': {
        needHost();
        if (req.body.on) await redis.set(K.lock, '1'); else await redis.del(K.lock);
        break;
      }
      case 'remove': {
        needHost();
        if (ph !== 'join') return fail(res, 409, 'Start a new round to change names');
        await redis.hdel(K.players, String(target));
        break;
      }
      case 'shuffle': {
        needHost();
        if (ph === 'revealed') return fail(res, 409, 'Chits are already out');
        const players = await loadPlayers();
        if (players.length < 3) return fail(res, 400, 'Need at least 3 people');
        const d = derange(players.length);
        const chits = {}, reset = {};
        players.forEach((p, i) => {
          chits[p.id] = players[d[i]].name;
          reset[p.id] = JSON.stringify({ name: p.name, opened: false, at: p.at });
        });
        await redis.multi().del(K.chits).hset(K.chits, chits).hset(K.players, reset).set(K.phase, 'shuffled').exec();
        break;
      }
      case 'reveal': {
        needHost();
        if (ph !== 'shuffled') return fail(res, 409, 'Shuffle first');
        await redis.set(K.phase, 'revealed');
        break;
      }
      case 'burn': {
        if (ph !== 'revealed') return fail(res, 409, 'Chits are not out yet');
        const raw = await redis.hget(K.players, me);
        const p = parse(raw);
        await redis.hdel(K.chits, me);
        if (p) await redis.hset(K.players, { [me]: JSON.stringify({ ...p, opened: true }) });
        break;
      }
      case 'reset': {
        needHost();
        await redis.multi().del(K.players).del(K.chits).del(K.lock).set(K.phase, 'join').exec();
        break;
      }
      default:
        return fail(res, 400, 'Unknown action');
    }
    return res.json(await state(me));
  } catch (e) {
    if (e.code >= 400 && e.code < 500) return fail(res, e.code, e.message);
    console.error(e);
    return fail(res, 500, 'Server error');
  }
}

async function state(me) {
  const [phase, host, players, lock] = await Promise.all([redis.get(K.phase), redis.get(K.host), loadPlayers(), redis.get(K.lock)]);
  const ph = phase || 'join';
  const joined = !!me && players.some((p) => p.id === me);
  // A chit is only ever sent to the phone whose token owns it.
  const chit = ph === 'revealed' && joined ? await redis.hget(K.chits, me) : null;
  return {
    phase: ph,
    hasHost: !!host,
    locked: !!lock,
    isHost: !!me && host === me,
    me: joined ? me : null,
    players: players.map(({ id, name, opened, invited }) => ({ id, name, opened: !!opened, invited: !!invited })),
    chit: chit || null,
  };
}
