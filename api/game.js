import { Redis } from '@upstash/redis';
import { randomInt } from 'node:crypto';
import { getUser, idForEmail } from '../lib/auth.js';

const redis = new Redis({
  url: process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN,
  automaticDeserialization: false,
});

// v2 keys: Google-account players. The old token-based keys (ss:*) are left untouched.
const K = { phase: 'g:phase', host: 'g:host', players: 'g:players', chits: 'g:chits', lock: 'g:lock' };
const HOST_EMAIL = (process.env.HOST_EMAIL || '').trim().toLowerCase();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const isId = (k) => /^[a-f0-9]{20}$/.test(k);
const parse = (s) => { try { return typeof s === 'string' ? JSON.parse(s) : s; } catch { return null; } };
const err = (code, message) => Object.assign(new Error(message), { code });

// With automaticDeserialization off, HGETALL returns a flat [field, value, ...] array.
async function loadPlayers() {
  const raw = (await redis.hgetall(K.players)) || [];
  const pairs = Array.isArray(raw) ? [] : Object.entries(raw);
  if (Array.isArray(raw)) for (let i = 0; i + 1 < raw.length; i += 2) pairs.push([String(raw[i]), raw[i + 1]]);
  return pairs
    .filter(([id]) => isId(id))
    .map(([id, v]) => ({ id, ...parse(v) }))
    .filter((p) => p.name)
    .sort((a, b) => a.at - b.at);
}

async function checkName(name, ownerId) {
  const clean = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 24);
  if (!clean) throw err(400, 'Enter a name');
  const players = await loadPlayers();
  if (players.some((p) => p.id !== ownerId && p.name.toLowerCase() === clean.toLowerCase())) throw err(409, `"${clean}" is taken. Add an initial.`);
  return { clean, prev: players.find((p) => p.id === ownerId) };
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

const unshuffle = () => redis.multi().del(K.chits).set(K.phase, 'join').exec();
const record = ({ id, ...rest }) => JSON.stringify(rest);

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const sess = await getUser(req);
    if (req.method === 'GET') return res.json(await state(sess));
    if (req.method !== 'POST') throw err(405, 'Method not allowed');
    if (!sess) throw err(401, 'Please sign in again');
    if (!String(req.headers['content-type'] || '').includes('application/json')) throw err(415, 'Bad request');

    const me = sess.id;
    const { action, name, id: target, email } = req.body || {};
    const [phase, host] = await Promise.all([redis.get(K.phase), redis.get(K.host)]);
    const ph = phase || 'join';
    const isHost = HOST_EMAIL ? sess.verified && sess.email === HOST_EMAIL : host === me;
    const needHost = () => { if (!isHost) throw err(403, 'Only the host can do that'); };
    const notRevealed = () => { if (ph === 'revealed') throw err(409, 'Chits are out. Reshuffle first to change people.'); };

    switch (action) {
      case 'claimHost':
        if (HOST_EMAIL) throw err(409, 'The host is set by email');
        if (!(await redis.set(K.host, me, { nx: true })) && !isHost) throw err(409, 'This game already has a host');
        break;
      case 'join': {
        if (ph !== 'join') throw err(409, 'The box is closed for this round');
        const { clean, prev } = await checkName(name, me);
        if (!prev && (await redis.get(K.lock))) throw err(423, 'The host has locked the box');
        await redis.hset(K.players, { [me]: JSON.stringify({ name: clean, email: sess.email, opened: false, at: prev?.at || Date.now() }) });
        break;
      }
      case 'add': {
        // Host adds someone by their Gmail; they get the chit when they sign in with it.
        needHost(); notRevealed();
        const e = String(email || '').trim().toLowerCase();
        if (!EMAIL_RE.test(e)) throw err(400, 'Enter their Google email');
        const pid = idForEmail(e);
        const { clean, prev } = await checkName(name, pid);
        await redis.hset(K.players, { [pid]: JSON.stringify({ name: clean, email: e, opened: false, at: prev?.at || Date.now() }) });
        if (ph === 'shuffled' && !prev) await unshuffle();
        break;
      }
      case 'remove':
        needHost(); notRevealed();
        await redis.hdel(K.players, String(target));
        if (ph === 'shuffled') await unshuffle();
        break;
      case 'rename': {
        needHost();
        const p = parse(await redis.hget(K.players, String(target)));
        if (!p) throw err(404, 'That person is not in the box');
        const { clean } = await checkName(name, String(target));
        await redis.hset(K.players, { [String(target)]: JSON.stringify({ ...p, name: clean }) });
        break;
      }
      case 'lock':
        needHost();
        if (req.body.on) await redis.set(K.lock, '1'); else await redis.del(K.lock);
        break;
      case 'shuffle': {
        needHost();
        const players = await loadPlayers();
        if (players.length < 3) throw err(400, 'Need at least 3 people');
        const d = derange(players.length);
        const chits = {}, reset = {};
        players.forEach((p, i) => {
          chits[p.id] = players[d[i]].id; // ids, so renames never break a draw
          reset[p.id] = record({ ...p, seen: false, opened: false });
        });
        await redis.multi().del(K.chits).hset(K.chits, chits).hset(K.players, reset).set(K.phase, 'shuffled').exec();
        break;
      }
      case 'reveal':
        needHost();
        if (ph !== 'shuffled') throw err(409, 'Shuffle first');
        await redis.set(K.phase, 'revealed');
        break;
      case 'seen': {
        if (ph !== 'revealed') throw err(409, 'Chits are not out yet');
        const p = parse(await redis.hget(K.players, me));
        if (p && !p.seen) await redis.hset(K.players, { [me]: JSON.stringify({ ...p, seen: true }) });
        break;
      }
      case 'burn': {
        if (ph !== 'revealed') throw err(409, 'Chits are not out yet');
        const p = parse(await redis.hget(K.players, me));
        await redis.hdel(K.chits, me);
        if (p) await redis.hset(K.players, { [me]: JSON.stringify({ ...p, seen: true, opened: true }) });
        break;
      }
      case 'reset':
        needHost();
        await redis.multi().del(K.players).del(K.chits).del(K.lock).set(K.phase, 'join').exec();
        break;
      default:
        throw err(400, 'Unknown action');
    }
    return res.json(await state(sess));
  } catch (e) {
    if (e.code >= 400 && e.code < 500) return res.status(e.code).json({ error: e.message });
    console.error(e);
    return res.status(500).json({ error: 'Server error' });
  }
}

async function state(sess) {
  const [phase, host, players, lock] = await Promise.all([redis.get(K.phase), redis.get(K.host), loadPlayers(), redis.get(K.lock)]);
  const ph = phase || 'join';
  const me = sess?.id || null;
  const isHost = !!sess && (HOST_EMAIL ? sess.verified && sess.email === HOST_EMAIL : host === me);
  const joined = !!me && players.some((p) => p.id === me);
  // A chit is only ever sent to its signed-in owner.
  const to = ph === 'revealed' && joined ? await redis.hget(K.chits, me) : null;
  return {
    user: sess ? { email: sess.email, name: sess.name, verified: sess.verified } : null,
    phase: ph,
    hasHost: !!(HOST_EMAIL || host),
    isHost,
    locked: !!lock,
    me: joined ? me : null,
    // Emails go to the host only, so friends don't see each other's addresses.
    players: players.map(({ id, name, seen, opened, email }) => ({ id, name, seen: !!(seen || opened), opened: !!opened, ...(isHost ? { email } : {}) })),
    chit: to ? players.find((p) => p.id === to)?.name || null : null,
  };
}
