import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { safeName } from './storage.js';

const KEEP_MS = 60 * 60 * 1000;
const STATES = ['waiting', 'received', 'saved'];

/**
 * Phones and other devices that receive through an open web page. Files sent
 * to them wait in a temporary folder for an hour so the page can save them.
 */
export function createBrowsers(spoolDir) {
  const connected = new Map(); // id -> { id, name, res }
  const files = new Map(); // token -> { owner, name, file, size, state }

  const emit = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const describe = (token) => ({ token, name: files.get(token).name, size: files.get(token).size });
  const remove = (token) => {
    const entry = files.get(token);
    files.delete(token);
    if (entry) fs.rm(entry.file, { force: true }, () => {});
  };
  const heartbeat = setInterval(() => {
    for (const { res } of connected.values()) res.write(': ping\n\n');
  }, 10000);
  heartbeat.unref();

  return {
    spoolDir,
    list: () => [...connected.values()].map(({ id, name }) => ({ id, name })),
    has: (id) => connected.has(id),
    file: (token) => files.get(token),

    connect(id, name, res) {
      connected.get(id)?.res.end();
      connected.set(id, { id, name, res });
      res.on('close', () => { if (connected.get(id)?.res === res) connected.delete(id); });
      // Anything sent while the page was briefly closed is still waiting.
      for (const [token, entry] of files) if (entry.owner === id) emit(res, 'file', describe(token));
    },

    deliver(id, file, originalName) {
      const token = crypto.randomUUID();
      files.set(token, { owner: id, name: safeName(originalName), file, size: fs.statSync(file).size, state: 'waiting' });
      setTimeout(() => remove(token), KEEP_MS).unref();
      const target = connected.get(id);
      if (target) emit(target.res, 'file', describe(token));
      return token;
    },

    /** Records how far a file has got. It never moves backwards. */
    advance(token, state) {
      const entry = files.get(token);
      if (entry && STATES.indexOf(state) > STATES.indexOf(entry.state)) entry.state = state;
      return !!entry;
    },

    stop() {
      clearInterval(heartbeat);
      for (const { res } of connected.values()) res.end();
    },
  };
}

/** Clears anything a previous run left behind. */
export function emptySpool(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return path.resolve(dir);
}
