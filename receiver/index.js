// Keeps a computer in the list without a page open. A Mac asks before it accepts; a computer
// without a screen, such as a Raspberry Pi, accepts by itself. Both only take files from their own network.
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import rtc from 'node-datachannel';

const SITE = process.env.WIFI_DROP_SITE ?? 'https://wifi-drop-ten.vercel.app';
const MAC = process.platform === 'darwin';
const NAME = process.env.WIFI_DROP_NAME ?? computerName();
// macOS guards Downloads with a permission, so a Mac gets a folder of its own.
const FOLDER = process.env.WIFI_DROP_FOLDER ?? path.join(os.homedir(), ...(MAC ? [] : ['Downloads']), 'WiFi Drop');
const STATE = process.env.WIFI_DROP_STATE ?? path.join(os.homedir(), '.wifi-drop', 'receiver.json');
const PUSH_SERVER = 'wss://push.services.mozilla.com/';
const KEEP_FREE = 5e9; // bytes to leave on the disk
const MAX_ACTIVE = 3;
const REFRESH_MS = 8 * 60_000; // the server lists a receiver for about 15 minutes after it was heard
const FALLBACK_MS = 60_000; // in case a push message is lost
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const log = (...args) => console.log(...args);

function computerName() {
  try { if (MAC) return execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8' }).trim() || 'Mac'; } catch { /* not set */ }
  return os.hostname();
}

const token = () => randomBytes(16).toString('hex');
function identity() {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  const fresh = { id: token(), secret: token(), room: token() };
  fs.mkdirSync(path.dirname(STATE), { recursive: true });
  fs.writeFileSync(STATE, JSON.stringify(fresh), { mode: 0o600 });
  return fresh;
}
const me = identity();

async function api(op, data = {}) {
  const res = await fetch(`${SITE}/api/op`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ op, ...me, ...data }), signal: AbortSignal.timeout(15_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `the server answered ${res.status}`);
  return body;
}

// --- Being found ---
const ecdh = createECDH('prime256v1');
const keys = { p256dh: ecdh.generateKeys('base64url'), auth: randomBytes(16).toString('base64url') };
let sub = null;
const join = () => api('join', { name: NAME, kind: MAC ? 'desktop' : 'server', sub });

/**
 * Waits for push messages, as a browser does, so that nothing has to be asked over and over.
 * A message only means "look in the mailbox", so its content is not read.
 */
function listen(vapidKey) {
  return new Promise((resolve) => {
    const ws = new WebSocket(PUSH_SERVER);
    let heard = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - heard > 11 * 60_000) ws.close();
      else if (ws.readyState === WebSocket.OPEN) ws.send('{}');
    }, 5 * 60_000);
    const end = () => { clearInterval(timer); resolve(); };
    ws.onopen = () => ws.send(JSON.stringify({ messageType: 'hello', use_webpush: true, uaid: '', broadcasts: {} }));
    ws.onclose = end;
    ws.onerror = () => { ws.close(); end(); };
    ws.onmessage = ({ data }) => {
      heard = Date.now();
      const m = JSON.parse(data);
      if (m.messageType === 'hello') ws.send(JSON.stringify({ messageType: 'register', channelID: randomUUID(), key: vapidKey }));
      if (m.messageType === 'register' && m.pushEndpoint) {
        sub = { endpoint: m.pushEndpoint, keys };
        join().then(() => log('Ready')).catch((err) => log('Could not register:', err.message));
      }
      if (m.messageType === 'notification') {
        ws.send(JSON.stringify({ messageType: 'ack', updates: [{ channelID: m.channelID, version: m.version, code: 100 }] }));
        check();
      }
    };
  });
}

// --- Mailbox ---
const waiting = new Map(); // transfer id -> function that takes the answer
const asking = new Map(); // transfer id -> function that closes the question
let active = 0;
let checking = null;
function check() {
  checking ??= (async () => {
    try {
      do {
        for (const m of (await api('poll')).messages) {
          if (m.type === 'offer' && Date.now() - m.at < 10 * 60_000) take(m);
          else if (m.type === 'cancel' && asking.has(m.t)) asking.get(m.t)();
          else waiting.get(m.t)?.(m);
        }
        if (waiting.size || asking.size) await sleep(waiting.size ? 500 : 3000);
      } while (waiting.size || asking.size);
    } catch (err) { log('Could not check for files:', err.message); } finally { checking = null; }
  })();
}

// No default button, so that pressing Return in another app can't accept a file.
const QUESTION = `on run argv
  try
    tell current application to activate
  end try
  beep
  set answer to display dialog (item 1 of argv) with title "WiFi Drop" buttons {"Decline", "Accept"} with icon note giving up after ((item 2 of argv) as integer)
  if gave up of answer then return "Decline"
  return button returned of answer
end run`;
const sizeText = (n) => (n < 1e6 ? `${Math.ceil(n / 1e3)} KB` : n < 1e9 ? `${(n / 1e6).toFixed(1)} MB` : `${(n / 1e9).toFixed(2)} GB`);
/** Shows Accept and Decline on this Mac. The names come from the sender, so they are passed as data, not as script. */
function ask(offer) {
  const more = offer.count > offer.names.length ? ` and ${offer.count - offer.names.length} more` : '';
  const text = `${offer.name} wants to send you ${offer.count === 1 ? '1 file' : `${offer.count} files`}\n\n${offer.names.join(', ')}${more} (${sizeText(offer.size)})`;
  const seconds = Math.max(Math.floor((offer.at + 9.5 * 60_000 - Date.now()) / 1000), 10); // the sender stops waiting after 10 minutes
  return new Promise((resolve) => {
    const child = execFile('osascript', ['-e', QUESTION, text, String(seconds)], (err, out) => {
      asking.delete(offer.t);
      if (err && !err.killed) log('Could not ask:', err.message);
      resolve(!err && out.trim() === 'Accept');
    });
    asking.set(offer.t, () => child.kill());
  });
}

async function take(offer) {
  const { bavail, bsize } = fs.statfsSync(FOLDER);
  if (active >= MAX_ACTIVE || offer.size > bavail * bsize - KEEP_FREE) {
    log(`Declined ${offer.count} file(s) from ${offer.name}: ${active >= MAX_ACTIVE ? 'busy' : 'not enough space'}`);
    return api('send', { to: offer.from, message: { type: 'deny', t: offer.t } }).catch(() => {});
  }
  active++;
  try {
    if (MAC && !await ask(offer)) {
      await api('send', { to: offer.from, message: { type: 'deny', t: offer.t } });
      return log(`Declined ${offer.count} file(s) from ${offer.name}`);
    }
    const saved = await receive(offer);
    log(`Received from ${offer.name}:`, saved.join(', '));
    if (MAC) execFile('open', ['-R', path.join(FOLDER, saved[0])], () => {}); // shows it in Finder
  } catch (err) {
    log(`Not received from ${offer.name}:`, err.message);
  } finally {
    waiting.delete(offer.t);
    active--;
  }
}

// --- Receiving ---
/** Whether an address is on one of this computer's own networks. */
export function isLocal(address) {
  const own = new net.BlockList();
  for (const { family, address: ip, cidr, internal } of Object.values(os.networkInterfaces()).flat()) {
    if (!internal) own.addSubnet(ip, Number(cidr.split('/')[1]), family.toLowerCase());
  }
  const plain = address.replace(/^::ffff:/i, '').replace(/%.*$/, '');
  return net.isIP(plain) > 0 && own.check(plain, net.isIP(plain) === 6 ? 'ipv6' : 'ipv4');
}

/** Leaves out the sender's internet addresses, or a connection could go out to the router and back. */
export const directOnly = (sdp) => sdp.split(/\r?\n/).filter((line) => !/^a=candidate:.* typ (srflx|relay)/.test(line)).join('\r\n');

export function safeName(name) {
  const base = String(name).split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_').replace(/^\.+/, '').trim();
  const ext = path.extname(base).slice(0, 20);
  let stem = base.slice(0, base.length - path.extname(base).length);
  while (Buffer.byteLength(stem + ext) > 200) stem = stem.slice(0, -1);
  return stem + ext || 'file';
}
/** Gives a finished file its name, or "name (2)" when that exists, never replacing anything. */
export function place(temp, name) {
  const { name: stem, ext } = path.parse(safeName(name));
  for (let n = 1; ; n++) {
    const target = path.join(FOLDER, n === 1 ? stem + ext : `${stem} (${n})${ext}`);
    try {
      fs.linkSync(temp, target); // fails if the name is taken
      fs.unlinkSync(temp);
      return path.basename(target);
    } catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
}

function receive(offer) {
  const pc = new rtc.PeerConnection('receiver', { iceServers: [] }); // the local network is all it needs
  let file = null;
  let watch;
  const done = new Promise((resolve, reject) => {
    const saved = [];
    let total = 0;
    let told = 0;
    let heard = Date.now();
    let limit = 100_000; // time to connect
    let trusted = false;
    let finished = false;
    const channel = pc.createDataChannel('files');
    const say = (m) => channel.sendMessage(JSON.stringify(m));
    const guard = (work) => (...args) => { try { work(...args); } catch (err) { reject(err); } };

    channel.onOpen(guard(() => {
      const from = pc.getSelectedCandidatePair()?.remote.address ?? '';
      if (!isLocal(from)) throw new Error(`${from || 'the sender'} is not on this network`);
      trusted = true;
      heard = Date.now();
      limit = 30_000;
    }));
    channel.onMessage(guard((data) => {
      if (!trusted || finished) return;
      heard = Date.now();
      if (typeof data === 'string') {
        const m = JSON.parse(data);
        if (file || m.type !== 'file' || !Number.isSafeInteger(m.size) || m.size < 0 || total + m.size > offer.size) throw new Error('the sender broke the rules');
        const temp = path.join(FOLDER, `.${token()}.part`);
        file = { name: m.name, size: m.size, got: 0, temp, fd: fs.openSync(temp, 'wx') };
      } else {
        const part = Buffer.from(data);
        if (!file || file.got + part.length > file.size) throw new Error('the sender broke the rules');
        for (let at = 0; at < part.length;) at += fs.writeSync(file.fd, part, at);
        file.got += part.length;
        total += part.length;
        if (total - told >= 256 * 1024) { told = total; say({ type: 'got', bytes: total }); }
      }
      if (file.got < file.size) return;
      fs.closeSync(file.fd);
      file.fd = null;
      saved.push(place(file.temp, file.name));
      file = null;
      if (saved.length < offer.count) return;
      finished = true;
      say({ type: 'got', bytes: total });
      say({ type: 'done' });
      setTimeout(resolve, 3000, saved); // lets "done" get through
    }));
    channel.onClosed(() => (finished ? resolve(saved) : reject(new Error('the connection was lost'))));
    pc.onStateChange((state) => { if (state === 'failed' && !finished) reject(new Error('could not connect')); });
    watch = setInterval(() => { if (!finished && Date.now() - heard > limit) reject(new Error('the sender went quiet')); }, 2000);

    (async () => {
      for (let i = 0; i < 40 && pc.gatheringState() !== 'complete'; i++) await sleep(50);
      const answer = new Promise((take) => { waiting.set(offer.t, take); setTimeout(take, 75_000, null); });
      await api('send', { to: offer.from, message: { type: 'accept', t: offer.t, sdp: pc.localDescription() } });
      check();
      const reply = await answer;
      waiting.delete(offer.t);
      if (reply?.type !== 'answer') throw new Error('the sender closed the page');
      pc.setRemoteDescription(directOnly(reply.sdp.sdp), reply.sdp.type);
    })().catch(reject);
  });
  return done.finally(() => {
    clearInterval(watch);
    if (file) { if (file.fd !== null) fs.closeSync(file.fd); fs.rmSync(file.temp, { force: true }); }
    pc.close();
  });
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  fs.mkdirSync(FOLDER, { recursive: true });
  for (const name of fs.readdirSync(FOLDER)) if (/^\.[0-9a-f]{32}\.part$/.test(name)) fs.rmSync(path.join(FOLDER, name)); // left by a crash
  log(`${NAME} saves files in ${FOLDER}`);
  if (MAC) { // makes macOS ask for local network access now, not in the middle of the first file
    const socket = dgram.createSocket('udp4');
    socket.on('error', () => socket.close());
    socket.send(Buffer.alloc(12), 5353, '224.0.0.251', () => socket.close());
  }
  const stop = () => { api('away').catch(() => {}).finally(() => process.exit()); setTimeout(() => process.exit(), 3000); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  setInterval(() => { join().catch((err) => log('Could not refresh:', err.message)); }, REFRESH_MS);
  setInterval(check, FALLBACK_MS);
  for (let pause = 2000; ; pause = Math.min(pause * 2, 5 * 60_000)) {
    const started = Date.now();
    try {
      const { vapidKey } = await api('config');
      await join();
      check();
      await listen(vapidKey);
    } catch (err) { log('Not connected:', err.message); }
    if (Date.now() - started > 10 * 60_000) pause = 2000;
    await sleep(pause);
  }
}
