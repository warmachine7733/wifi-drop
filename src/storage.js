import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

/** Reduces an untrusted name to a plain filename valid on Windows, macOS and Linux. */
export function safeName(raw) {
  let name = String(raw ?? '').split(/[\\/]/).pop()
    .replace(/[\x00-\x1f<>:"|?*]/g, '_')
    .replace(/[. ]+$/, '')
    .trim();
  if (!name) name = 'file';
  if (RESERVED.test(name)) name = `_${name}`;
  // Filesystems limit names to 255 bytes; leave room for a " (2)" suffix.
  const ext = path.extname(name).slice(0, 20);
  let stem = ext ? name.slice(0, -path.extname(name).length) : name;
  while (Buffer.byteLength(stem + ext) > 200) stem = [...stem].slice(0, -1).join('');
  return stem + ext;
}

/** Atomically claims an unused filename: "a.jpg", then "a (2).jpg", and so on. */
async function reserve(dir, name) {
  const { name: stem, ext } = path.parse(name);
  for (let n = 1; ; n++) {
    const target = path.join(dir, n === 1 ? name : `${stem} (${n})${ext}`);
    try {
      await (await fsp.open(target, 'wx')).close();
      return target;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
}

/** Streams to a temporary file and renames it once complete, so partial files never appear. */
export async function saveStream(stream, dir, rawName) {
  const temp = path.join(dir, `.${crypto.randomUUID()}.part`);
  let target;
  try {
    fs.mkdirSync(dir, { recursive: true }); // sync: the stream needs its consumer attached now
    await pipeline(stream, fs.createWriteStream(temp, { flags: 'wx' }));
    target = await reserve(dir, safeName(rawName));
    await fsp.rename(temp, target);
    return target;
  } catch (err) {
    stream.resume(); // lets the rest of the request drain
    await fsp.rm(temp, { force: true });
    if (target) await fsp.rm(target, { force: true });
    throw err;
  }
}
