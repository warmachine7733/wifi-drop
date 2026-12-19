/** The few Redis commands this app uses, in memory, for tests and local development. */
export function memoryRedis() {
  const data = new Map();
  const get = (key, empty) => { if (!data.has(key)) data.set(key, empty); return data.get(key); };
  const commands = {
    HGETALL: (key) => [...(data.get(key) ?? [])].flat(),
    HGET: (key, field) => data.get(key)?.get(field) ?? null,
    HSET: (key, field, value) => { get(key, new Map()).set(field, String(value)); return 1; },
    DEL: (...keys) => keys.filter((key) => data.delete(key)).length,
    HDEL: (key, ...fields) => fields.filter((field) => data.get(key)?.delete(field)).length,
    HEXISTS: (key, field) => Number(data.get(key)?.has(field) ?? false),
    HLEN: (key) => data.get(key)?.size ?? 0,
    MGET: (...names) => names.map((key) => data.get(key) ?? null),
    PING: () => 'PONG',
    RPUSH: (key, value) => get(key, []).push(value),
    LTRIM: (key, start) => { data.set(key, (data.get(key) ?? []).slice(start)); return 'OK'; },
    LPOP: (key, count) => { const items = data.get(key)?.splice(0, count); return items?.length ? items : null; },
    GET: (key) => data.get(key) ?? null,
    SET: (key, value) => { data.set(key, String(value)); return 'OK'; },
    INCR: (key) => { data.set(key, (data.get(key) ?? 0) + 1); return data.get(key); },
    EXPIRE: () => 1,
  };
  return async (list) => list.map(([name, ...args]) => commands[name](...args));
}
