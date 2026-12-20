import { createHash, randomInt, timingSafeEqual } from 'node:crypto';

const ROOM_TTL = 90 * 24 * 3600; // seconds
const BOX_TTL = 15 * 60;
const CODE_TTL = 10 * 60;
const AWAKE_MS = 150_000; // browsers run hidden tabs only once a minute
const PHONE_AWAKE_MS = 45_000; // an open phone checks in at least every 25 seconds, and a closed one can't always say so
const RECEIVER_MS = 15 * 60_000; // a receiver (server or desktop) checks in rarely, as push messages wake it
const FORGET_MS = 30 * 24 * 3600 * 1000;
const NET_TTL = 24 * 3600;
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
    // `n` tells the tries of one transfer apart, as a phone that was locked connects again.
    return { type: m.type, t: m.t, sdp: { type, sdp }, ...(Number.isSafeInteger(m.n) ? { n: m.n } : {}) };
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
 * A device sees the members of its group, plus any device with the page open behind
 * the same internet address, which normally means the same Wi-Fi. Some providers put
 * several homes behind one address, so being nearby only allows offering files.
 * Accepting an offer adds each device to the other's group, without sharing the group's key.
 *
 * Redis: dev:<id> is a device's record, at:<id> is when it was last awake, group:<hash>
 * and net:<hash> map device ids to times, box:<hash of secret> is a mailbox,
 * link:<transfer> says who takes part in a transfer, code:<code> is a group.
 */
export function createApi({ redis, push, vapidKey, now = Date.now }) {
  async function limit(name, ip, max, seconds) {
    const key = `limit:${name}:${hash(ip)}`;
    const [n] = await redis([['INCR', key], ['EXPIRE', key, seconds, 'NX']]);
    if (n > max) throw new ApiError(429, 'Too many tries. Wait a few minutes.');
  }
  const pairs = (flat) => Array.from({ length: (flat?.length ?? 0) / 2 }, (_, i) => [flat[2 * i], Number(flat[2 * i + 1])]);
  const parse = (json) => (json ? JSON.parse(json) : null);
  function verify(record, { room, secret }) {
    if (!record || !same(record.box, hash(secret)) || record.group !== hash(room)) throw new ApiError(410, 'This device is no longer in the group.');
    return record;
  }
  /** Checks the caller, marks it awake and lists what it can send to. */
  async function look({ room, id, secret }, ip) {
    const [group, net] = [`group:${hash(room)}`, `net:${hash(ip)}`];
    const [json, groupFlat, netFlat] = await redis([['GET', `dev:${id}`], ['HGETALL', group], ['HGETALL', net]]);
    const record = verify(parse(json), { room, secret });
    const members = new Map(pairs(groupFlat));
    if (!members.has(id)) throw new ApiError(410, 'This device is no longer in the group.');
    const around = pairs(netFlat);
    const near = around.filter(([other, at]) => !members.has(other) && now() - at < AWAKE_MS).sort((a, b) => b[1] - a[1]).slice(0, MAX_DEVICES);
    const stale = around.filter(([, at]) => now() - at > NET_TTL * 1000).map(([other]) => other);
    const seen = now() + (['server', 'desktop'].includes(record.kind) ? RECEIVER_MS - AWAKE_MS : 0);
    const ids = [...members.keys(), ...near.map(([other]) => other)].filter((other) => other !== id);
    const [records, times] = await redis([
      ids.length ? ['MGET', ...ids.map((other) => `dev:${other}`)] : ['PING'],
      ids.length ? ['MGET', ...ids.map((other) => `at:${other}`)] : ['PING'],
      ['SET', `at:${id}`, seen, 'EX', ROOM_TTL], ['HSET', net, id, seen], ['EXPIRE', net, NET_TTL],
      ...(record.net === hash(ip) ? [] : [['SET', `dev:${id}`, JSON.stringify({ ...record, net: hash(ip) }), 'EX', ROOM_TTL]]),
      ...(stale.length ? [['HDEL', net, ...stale]] : []),
    ]);
    const found = ids.map((other, i) => ({ id: other, at: Number(times[i] ?? 0), record: parse(records[i]) }))
      .filter((d) => d.record && now() - d.at < FORGET_MS);
    // The same phone gets a new id when the page moves to the Home Screen, or is added there again.
    // Of sleeping copies only the best one is listed: one that can be alerted, then the latest.
    // Other browsers on the caller's own computer. A page opened before this was known has no mark, so its name decides.
    const itself = ({ record: r }) => !!record.machine && r.kind === 'computer' && r.net === hash(ip)
      && (r.machine ? r.machine === record.machine : !!record.system && r.name.startsWith(record.system));
    const awake = (d) => now() - d.at < (['phone', 'tablet'].includes(d.record.kind) ? PHONE_AWAKE_MS : AWAKE_MS);
    const better = (e, d) => (!!e.record.sub === !!d.record.sub ? e.at > d.at : !!e.record.sub);
    const replaced = (d) => !awake(d) && found.some((e) => e !== d && better(e, d) && e.record.net === d.record.net && e.record.name === d.record.name);
    return found.filter((d) => !itself(d) && !replaced(d) && (members.has(d.id) || awake(d))).map((d) => [d.id, awake(d), d.record]).map(([other, isAwake, r]) => (
      { id: other, name: r.name, kind: r.kind, awake: isAwake, alerts: !!r.sub, near: !members.has(other) }));
  }

  const ops = {
    async config() { return { vapidKey }; },

    /** Adds this device, or updates its name and notification address. */
    async join(body, ip) {
      const { room, id, secret, name, kind, sub, system, machine } = body;
      const group = `group:${hash(room)}`;
      const [json, size] = await redis([['GET', `dev:${id}`], ['HLEN', group]]);
      const old = parse(json);
      if (old && !same(old.box, hash(secret))) throw new ApiError(410, 'This device is no longer in the group.');
      if (old?.group !== hash(room)) {
        await limit('join', ip, 40, 3600);
        if (size >= MAX_DEVICES) throw new ApiError(409, 'This group is full.');
      }
      const record = {
        name: clean(name, 40) || 'Unnamed device',
        kind: ['phone', 'tablet', 'computer', 'server', 'desktop'].includes(kind) ? kind : 'computer',
        box: hash(secret), sub: cleanSubscription(sub), group: hash(room), net: hash(ip),
        ...(isToken(machine) ? { machine, system: clean(system, 20) } : {}),
      };
      await redis([
        ['SET', `dev:${id}`, JSON.stringify(record), 'EX', ROOM_TTL], ['HSET', group, id, now()], ['EXPIRE', group, ROOM_TTL],
        ...(old && old.group !== hash(room) ? [['HDEL', `group:${old.group}`, id]] : []),
      ]);
      return { devices: await look(body, ip), alerts: !!record.sub };
    },

    async hello(body, ip) { return { devices: await look(body, ip) }; },

    async away({ room, id, secret }, ip) {
      const [json] = await redis([['GET', `dev:${id}`]]);
      verify(parse(json), { room, secret });
      await redis([['SET', `at:${id}`, now() - AWAKE_MS, 'EX', ROOM_TTL], ['HDEL', `net:${hash(ip)}`, id]]);
      return {};
    },

    /** Two devices remember each other after one scanned the other's code, which holds that one's id and group key. */
    async pair({ room, id, secret, target, code }, ip) {
      if (!isToken(target) || !isToken(code) || target === id) throw new ApiError(400, 'Bad request');
      await limit('pair', ip, 40, 3600);
      const [mine, theirs] = await redis([['GET', `dev:${id}`], ['GET', `dev:${target}`]]);
      const { group } = verify(parse(mine), { room, secret });
      const other = parse(theirs)?.group;
      if (other !== hash(code)) throw new ApiError(404, 'That code is no longer valid. Scan it again.');
      await redis([['HSET', `group:${group}`, target, now()], ['HSET', `group:${other}`, id, now()]]);
      return {};
    },

    /** Erases this device, when it starts over as a new one. */
    async leave({ room, id, secret }, ip) {
      const [json] = await redis([['GET', `dev:${id}`]]);
      const record = verify(parse(json), { room, secret });
      await redis([['DEL', `dev:${id}`, `at:${id}`, `box:${record.box}`], ['HDEL', `group:${record.group}`, id], ['HDEL', `net:${hash(ip)}`, id], ...(record.net ? [['HDEL', `net:${record.net}`, id]] : [])]);
      return {};
    },

    /** Removes a device from this one's group, and this one from that device's. */
    async forget({ room, id, secret, target }) {
      if (!isToken(target)) throw new ApiError(400, 'Bad request');
      const [mine, theirs] = await redis([['GET', `dev:${id}`], ['GET', `dev:${target}`]]);
      const { group } = verify(parse(mine), { room, secret });
      const other = parse(theirs)?.group;
      await redis([['HDEL', `group:${group}`, target], ...(other && other !== group ? [['HDEL', `group:${other}`, id]] : [])]);
      return {};
    },

    async send({ room, id, secret, to, message }, ip) {
      const body = cleanMessage(message);
      if (!body || !isToken(to)) throw new ApiError(400, 'Bad request');
      const link = `link:${body.t}`;
      const [mine, theirs, linked, member, nearAt] = await redis([
        ['GET', `dev:${id}`], ['GET', `dev:${to}`], ['GET', link],
        ['HEXISTS', `group:${hash(room)}`, to], ['HGET', `net:${hash(ip)}`, to],
      ]);
      const sender = verify(parse(mine), { room, secret });
      const target = parse(theirs);
      if (body.type === 'offer') {
        const near = now() - Number(nearAt ?? 0) < AWAKE_MS;
        if (!target || linked || !(member || near)) throw new ApiError(404, 'That device is no longer available.');
        if (!member) await limit('offer', ip, 60, 600);
      } else {
        // Only the two devices in a transfer can talk about it.
        const [from, recipient] = (linked ?? '').split(' ');
        const allowed = ['accept', 'deny'].includes(body.type) ? id === recipient && to === from : id === from && to === recipient;
        if (!target || !allowed) throw new ApiError(404, 'That transfer is over.');
      }
      const box = `box:${target.box}`;
      await redis([
        ['RPUSH', box, JSON.stringify({ ...body, from: id, name: sender.name, at: now() })], ['LTRIM', box, -100, -1], ['EXPIRE', box, BOX_TTL],
        ...(body.type === 'offer' ? [['SET', link, `${id} ${to}`, 'EX', BOX_TTL]] : []),
        ...(body.type === 'accept' ? [['EXPIRE', link, BOX_TTL], ['HSET', `group:${sender.group}`, to, now()], ['HSET', `group:${target.group}`, id, now()]] : []),
      ]);
      if (body.type !== 'offer' || !target.sub) return { alerted: false };
      const what = body.count === 1 ? body.names[0] : `${body.count} files`;
      const result = await push(target.sub, { title: `${sender.name} wants to send you ${what}`, t: body.t });
      if (result === 'gone') await redis([['SET', `dev:${to}`, JSON.stringify({ ...target, sub: null }), 'EX', ROOM_TTL]]);
      return { alerted: result === 'sent' };
    },

    async poll({ secret }) {
      const [messages] = await redis([['LPOP', `box:${hash(secret)}`, 20]]);
      return { messages: (messages ?? []).map((m) => JSON.parse(m)) };
    },

    /** A short code, for when a link or QR code can't be used. */
    async code({ room, id, secret }) {
      const [json] = await redis([['GET', `dev:${id}`]]);
      verify(parse(json), { room, secret });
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
