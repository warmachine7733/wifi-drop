import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { safeName } from './storage.js';

const KEEP_FILES_MS = 24 * 60 * 60 * 1000;
const KEEP_PHONES_MS = 7 * 24 * 60 * 60 * 1000;
const STATES = ['waiting', 'received', 'saved'];

/**
 * Phones and other devices that receive through an open web page. Phones freeze
 * the page when locked, so they stay listed while asleep. Files sent to them wait
 * in `spoolDir` for a day, and both survive a restart.
 */
export function createBrowsers(spoolDir) {
  const indexFile = `${spoolDir}.json`;
  const connected = new Map(); // id -> { id, name, address, res }
  const phones = new Map(); // id -> { id, name, address, seen }, awake or asleep
  const files = new Map(); // token -> { owner, name, file, size, state, expires }

  const store = () => {
    const temp = `${indexFile}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ phones: [...phones.values()], files: [...files] }));
    fs.renameSync(temp, indexFile);
  };
  const emit = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const describe = (token) => ({ token, name: files.get(token).name, size: files.get(token).size });
  const expire = () => {
    let changed = false;
    for (const [token, entry] of files) {
      if (entry.expires > Date.now()) continue;
      files.delete(token);
      fs.rm(entry.file, { force: true }, () => {});
      changed = true;
    }
    for (const [id, phone] of phones) {
      if (connected.has(id) || phone.seen + KEEP_PHONES_MS > Date.now()) continue;
      phones.delete(id);
      changed = true;
    }
    if (changed) store();
  };
  const heartbeat = setInterval(() => {
    for (const { res } of connected.values()) res.write(': ping\n\n');
    expire();
  }, 10000);
  heartbeat.unref();

  return {
    spoolDir,
    has: (id) => connected.has(id) || phones.has(id),
    file: (token) => files.get(token),
    list: () => [...new Map([...phones, ...connected]).values()].map(({ id, name, address, seen }) => (
      { id, name, address, online: connected.has(id), seen: connected.has(id) ? Date.now() : seen })),

    /** Loads what a previous run left. Call only once no other copy can be using the folder. */
    restore() {
      fs.mkdirSync(spoolDir, { recursive: true });
      try {
        const saved = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
        for (const phone of saved.phones) phones.set(phone.id, phone);
        for (const [token, entry] of saved.files) if (fs.existsSync(entry.file)) files.set(token, entry);
      } catch (err) {
        if (err.code !== 'ENOENT') console.error(`Could not read ${indexFile}: ${err.message}`);
      }
      const wanted = new Set([...files.values()].map((entry) => path.basename(entry.file)));
      for (const name of fs.readdirSync(spoolDir)) {
        if (!wanted.has(name)) fs.rmSync(path.join(spoolDir, name), { recursive: true, force: true });
      }
      expire();
    },

    connect(id, name, res, { address, phone = false } = {}) {
      connected.get(id)?.res.end();
      connected.set(id, { id, name, address, res });
      if (phone) {
        // The same phone gets a new id when the page moves to the Home Screen.
        for (const old of [...phones.values()]) {
          if (old.id === id || connected.has(old.id) || old.address !== address || old.name !== name) continue;
          phones.delete(old.id);
          for (const entry of files.values()) if (entry.owner === old.id) entry.owner = id;
        }
        phones.set(id, { id, name, address, seen: Date.now() });
        store();
      }
      res.on('close', () => {
        if (connected.get(id)?.res !== res) return;
        connected.delete(id);
        if (!phones.has(id)) return;
        phones.get(id).seen = Date.now();
        store();
      });
      // Anything sent while the page was closed is still waiting.
      for (const [token, entry] of files) if (entry.owner === id) emit(res, 'file', describe(token));
    },

    deliver(id, file, originalName) {
      const token = crypto.randomUUID();
      files.set(token, {
        owner: id, name: safeName(originalName), file, size: fs.statSync(file).size, state: 'waiting', expires: Date.now() + KEEP_FILES_MS,
      });
      store();
      const target = connected.get(id);
      if (target) emit(target.res, 'file', describe(token));
      return token;
    },

    /** Records how far a file has got. It never moves backwards. */
    advance(token, state) {
      const entry = files.get(token);
      if (entry && STATES.indexOf(state) > STATES.indexOf(entry.state)) {
        entry.state = state;
        store();
      }
      return !!entry;
    },

    stop() {
      clearInterval(heartbeat);
      for (const { res } of connected.values()) res.end();
    },
  };
}
