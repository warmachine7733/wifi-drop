import { createHash, randomInt, timingSafeEqual } from 'node:crypto';

const ROOM_TTL = 90 * 24 * 3600; // seconds
const BOX_TTL = 15 * 60;
const CODE_TTL = 10 * 60;
const AWAKE_MS = 75_000;
const FORGET_MS = 30 * 24 * 3600 * 1000;
const MAX_DEVICES = 50;
const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // none that look alike

const hash = (text) => createHash('sha256').update(text).digest('hex');
const isToken = (value) => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
const clean = (value, max) => String(value ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, max);
const same = (a, b) => timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));

// The server posts to this address, so it must belong to a real push service.
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
function cleanSubscription(sub) {
  try {
    const url = new URL(sub.endpoint);
    if (url.protocol !== 'https:' || url.port || !PUSH_HOSTS.test(url.hostname) || sub.endpoint.length > 1000) return null;
    const { p256dh, auth } = sub.keys;
    if (![p256dh, auth].every((k) => typeof k === 'string' && /^[\w-]{10,200}=*$/.test(k))) return null;
    return { endpoint: sub.endpoint, keys: { p256dh, auth } };
  } catch {
    return null;
  }
}

/** Keeps only known fields of a message from one device to another. */
function cleanMessage(m) {
  if (!m || !isToken(m.t)) return null;
  if (['deny', 'cancel'].includes(m.type)) return { type: m.type, t: m.t };
  if (['accept', 'answer'].includes(m.type)) {
    const { type, sdp } = m.sdp ?? {};
    if (!['offer', 'answer'].includes(type) || typeof sdp !== 'string' || sdp.length > 16_000) return null;
    return { type: m.type, t: m.t, sdp: { type, sdp } };
  }
  if (m.type === 'offer') {
    if (!Number.isInteger(m.count) || m.count < 1 || !(m.size >= 0) || !Array.isArray(m.names)) return null;
    return { type: 'offer', t: m.t, count: m.count, size: Number(m.size), names: m.names.slice(0, 3).map((n) => clean(n, 120) || 'file') };
  }
  return null;
}

export class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/**
 * Introduces devices to each other. Files never come here: they go directly
 * between the two browsers.
 *
 * Redis: room:<hash> maps device id to its record, seen:<hash> maps device id to when
 * it was last awake, box:<hash of secret> is a device's mailbox, code:<code> is a room.
 */
export function createApi({ redis, push, vapidKey, now = Date.now }) {
  const keys = (room) => { const h = hash(room); return [`room:${h}`, `seen:${h}`]; };

  async function limit(name, ip, max, seconds) {
    const key = `limit:${name}:${hash(ip)}`;
    const [n] = await redis([['INCR', key], ['EXPIRE', key, seconds, 'NX']]);
    if (n > max) throw new ApiError(429, 'Too many tries. Wait a few minutes.');
  }
  function readRoom(flat) {
    const records = new Map();
    for (let i = 0; i < (flat?.length ?? 0); i += 2) records.set(flat[i], JSON.parse(flat[i + 1]));
    return records;
  }
  function member(records, { id, secret }) {
    const record = records.get(id);
    if (!record || !same(record.box, hash(secret))) throw new ApiError(410, 'This device is no longer in the group.');
    return record;
  }
  function listFor(id, records, seenFlat) {
    const seen = new Map();
    for (let i = 0; i < (seenFlat?.length ?? 0); i += 2) seen.set(seenFlat[i], Number(seenFlat[i + 1]));
    return [...records]
      .filter(([other, r]) => other !== id && now() - Math.max(seen.get(other) ?? 0, r.joined) < FORGET_MS)
      .sort(([, a], [, b]) => a.joined - b.joined)
      .map(([other, r]) => ({ id: other, name: r.name, kind: r.kind, awake: now() - (seen.get(other) ?? 0) < AWAKE_MS, alerts: !!r.sub }));
  }

  const ops = {
    async config() { return { vapidKey }; },

    /** Adds this device, or updates its name and notification address. */
    async join({ room, id, secret, name, kind, sub }, ip) {
      const [roomKey, seenKey] = keys(room);
      const [flat, seenFlat] = await redis([['HGETALL', roomKey], ['HGETALL', seenKey]]);
      const records = readRoom(flat);
      const known = records.has(id);
      if (known) member(records, { id, secret });
      else {
        await limit('join', ip, 40, 3600);
        if (records.size >= MAX_DEVICES) throw new ApiError(409, 'This group is full.');
      }
      const record = {
        name: clean(name, 40) || 'Unnamed device',
        kind: ['phone', 'tablet', 'computer'].includes(kind) ? kind : 'computer',
        box: hash(secret), sub: cleanSubscription(sub), joined: records.get(id)?.joined ?? now(),
      };
      await redis([
        ['HSET', roomKey, id, JSON.stringify(record)], ['HSET', seenKey, id, now()],
        ['EXPIRE', roomKey, ROOM_TTL], ['EXPIRE', seenKey, ROOM_TTL],
      ]);
      records.set(id, record);
      return { devices: listFor(id, records, seenFlat), alerts: !!record.sub };
    },

    async hello({ room, id, secret }) {
      const [roomKey, seenKey] = keys(room);
      const [flat, seenFlat] = await redis([['HGETALL', roomKey], ['HGETALL', seenKey]]);
      const records = readRoom(flat);
      member(records, { id, secret });
      await redis([['HSET', seenKey, id, now()]]);
      return { devices: listFor(id, records, seenFlat) };
    },

    async away({ room, id, secret }) {
      const [roomKey, seenKey] = keys(room);
      const [json] = await redis([['HGET', roomKey, id]]);
      member(new Map(json ? [[id, JSON.parse(json)]] : []), { id, secret });
      await redis([['HSET', seenKey, id, now() - AWAKE_MS]]);
      return {};
    },

    async forget({ room, id, secret, target }) {
      const [roomKey, seenKey] = keys(room);
      const [flat] = await redis([['HGETALL', roomKey]]);
      member(readRoom(flat), { id, secret });
      if (!isToken(target)) throw new ApiError(400, 'Bad request');
      await redis([['HDEL', roomKey, target], ['HDEL', seenKey, target]]);
      return {};
    },

    async send({ room, id, secret, to, message }) {
      const [roomKey] = keys(room);
      const [flat] = await redis([['HGETALL', roomKey]]);
      const records = readRoom(flat);
      const sender = member(records, { id, secret });
      const target = records.get(to);
      if (!target) throw new ApiError(404, 'That device has left the group.');
      const body = cleanMessage(message);
      if (!body) throw new ApiError(400, 'Bad request');
      const box = `box:${target.box}`;
      await redis([['RPUSH', box, JSON.stringify({ ...body, from: id, name: sender.name, at: now() })], ['LTRIM', box, -100, -1], ['EXPIRE', box, BOX_TTL]]);
      if (body.type !== 'offer' || !target.sub) return { alerted: false };
      const what = body.count === 1 ? body.names[0] : `${body.count} files`;
      const result = await push(target.sub, { title: `${sender.name} wants to send you ${what}`, t: body.t });
      if (result === 'gone') await redis([['HSET', roomKey, to, JSON.stringify({ ...target, sub: null })]]);
      return { alerted: result === 'sent' };
    },

    async poll({ secret }) {
      const [messages] = await redis([['LPOP', `box:${hash(secret)}`, 20]]);
      return { messages: (messages ?? []).map((m) => JSON.parse(m)) };
    },

    /** A short code, for when a link or QR code can't be used. */
    async code({ room, id, secret }) {
      const [roomKey] = keys(room);
      const [flat] = await redis([['HGETALL', roomKey]]);
      member(readRoom(flat), { id, secret });
      const code = Array.from({ length: 6 }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join('');
      await redis([['SET', `code:${code}`, room, 'EX', CODE_TTL]]);
      return { code };
    },

    async redeem({ code }, ip) {
      await limit('code', ip, 20, 600);
      const key = clean(code, 20).toUpperCase().replace(/[^A-Z0-9]/g, '');
      const [room] = await redis([['GET', `code:${key}`]]);
      if (!room) throw new ApiError(404, 'That code is wrong or has expired.');
      return { room };
    },
  };

  const open = new Set(['config', 'redeem']);
  return async function handle(body, ip = '') {
    if (!body || !Object.hasOwn(ops, body.op)) throw new ApiError(400, 'Bad request');
    if (!open.has(body.op) && ![body.room, body.id, body.secret].every(isToken)) throw new ApiError(400, 'Bad request');
    return ops[body.op](body, ip);
  };
}
