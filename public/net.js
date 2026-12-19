// Talks to the server to find devices, and straight to the other device to move files.

export const newToken = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

const OFFER_MS = 10 * 60_000;
const CHUNK = 64 * 1024;
const READ = 1024 * 1024;
const ICE = { iceServers: [] }; // none on purpose: files may only take a path inside the local network
/** Leaves out any internet address the other device reports. */
const localOnly = ({ type, sdp }) => ({ type, sdp: sdp.split(/\r?\n/).filter((line) => !/^a=candidate:.* typ (srflx|relay)/.test(line)).join('\r\n') });
const NO_PATH = 'the devices could not reach each other. Put both on the same Wi-Fi and turn off any VPN';

export const me = JSON.parse(localStorage.me ?? 'null') ?? { id: newToken(), secret: newToken(), room: null, name: '' };
export function saveMe(changes) { localStorage.me = JSON.stringify(Object.assign(me, changes)); }

export async function api(op, data = {}) {
  const { room, id, secret } = me;
  const res = await fetch('/api/op', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ op, room, id, secret, ...data }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error ?? 'the server did not answer'), { status: res.status });
  return body;
}
export function sayAway() {
  const { room, id, secret } = me;
  navigator.sendBeacon('/api/op', JSON.stringify({ op: 'away', room, id, secret }));
}

// --- Mailbox ---
const waiting = new Map(); // transfer id -> function that takes the next message about it
let hooks = {};
let transfers = 0; // asking, connecting or moving files
let urgent = 0; // connecting right now
let lastTouch = Date.now();
let stopped = false;
let nudge = () => {};
addEventListener('pointerdown', () => { lastTouch = Date.now(); });

let asked = false;
/** Checks for messages right away, even in a hidden tab. */
export const check = () => { asked = true; nudge(); };
export function stopPolling() { stopped = true; }
export function startPolling(callbacks) {
  hooks = callbacks;
  (async () => {
    while (!stopped) {
      // Reading the mailbox empties it, so a page that may be shut down at any moment leaves it alone.
      if (me.room && (document.hidden ? hooks.mayRunHidden && (transfers || asked || hooks.listenHidden()) : true)) {
        asked = false;
        let messages = [];
        try { ({ messages } = await api('poll')); } catch { /* offline for a moment; try again */ }
        for (const m of messages) {
          if (Date.now() - m.at > OFFER_MS + 60_000) continue;
          try {
            if (m.type === 'offer') hooks.offer(m);
            else if (m.type === 'cancel' && !waiting.has(m.t)) hooks.cancel(m.t);
            else waiting.get(m.t)?.(m);
          } catch (err) { console.error(err); }
        }
      }
      const pause = urgent ? 500 : transfers ? 1500 : document.hidden ? 20_000 : Date.now() - lastTouch < 5 * 60_000 ? 3000 : 10_000;
      await new Promise((resolve) => { nudge = resolve; setTimeout(resolve, pause); });
    }
  })();
}
/** The next message about a transfer, or null after `ms`. */
function nextMessage(t, ms) {
  return new Promise((resolve) => {
    const done = (m) => { clearTimeout(timer); waiting.delete(t); resolve(m); };
    const timer = setTimeout(done, ms, null);
    waiting.set(t, done);
  });
}
const tell = (to, message) => api('send', { to, message });

// --- Direct connection ---
const within = (promise, ms, message) => Promise.race([promise, new Promise((_, reject) => { setTimeout(() => reject(new Error(message)), ms); })]);
/** Waits for this device's addresses, so each side needs to send only one message. */
async function describe(pc, description) {
  await pc.setLocalDescription(description);
  if (pc.iceGatheringState !== 'complete') {
    await new Promise((resolve) => {
      pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') resolve(); });
      setTimeout(resolve, 2000);
    });
  }
  const { type, sdp } = pc.localDescription;
  return { type, sdp };
}
const opened = (channel) => new Promise((resolve) => {
  if (channel.readyState === 'open') resolve(channel);
  else channel.addEventListener('open', () => resolve(channel));
});
async function busy(work) {
  transfers++;
  const lock = await navigator.wakeLock?.request('screen').catch(() => null);
  try { return await work(); } finally { transfers--; lock?.release().catch(() => {}); }
}
async function hurry(work) {
  urgent++;
  nudge();
  try { return await work(); } finally { urgent--; }
}

/**
 * Asks `to` to take the files, then sends them. Progress counts what the other
 * device confirms, not what has left this one. Resolves once it has everything.
 */
export function sendFiles(to, files, { asked, connecting, progress }) {
  return busy(async () => {
    const t = newToken();
    const size = files.reduce((n, f) => n + f.size, 0);
    const reply = nextMessage(t, OFFER_MS);
    const leave = () => { const { room, id, secret } = me; navigator.sendBeacon('/api/op', JSON.stringify({ op: 'send', room, id, secret, to, message: { type: 'cancel', t } })); };
    addEventListener('pagehide', leave);
    let pc;
    try {
      const { alerted } = await tell(to, { type: 'offer', t, count: files.length, size, names: files.slice(0, 3).map((f) => f.name) });
      asked(alerted);
      const answer = await reply;
      if (!answer) { leave(); throw new Error('there was no answer'); }
      if (answer.type !== 'accept') throw Object.assign(new Error('it was declined'), { declined: true });

      connecting();
      pc = new RTCPeerConnection(ICE);
      const incoming = new Promise((resolve) => { pc.ondatachannel = (e) => resolve(e.channel); });
      await pc.setRemoteDescription(localOnly(answer.sdp));
      await tell(to, { type: 'answer', t, sdp: await describe(pc, await pc.createAnswer()) });
      const channel = await within(incoming.then(opened), 25_000, NO_PATH);
      await stream(pc, channel, files, progress);
    } finally {
      removeEventListener('pagehide', leave);
      waiting.delete(t);
      pc?.close();
    }
  });
}

async function stream(pc, channel, files, progress) {
  let confirmed = 0;
  let heard = Date.now();
  let watch;
  const finished = new Promise((resolve, reject) => {
    channel.onmessage = ({ data }) => {
      const m = JSON.parse(data);
      heard = Date.now();
      if (m.type === 'got') progress(confirmed = m.bytes);
      if (m.type === 'done') resolve();
    };
    const lost = () => reject(new Error('the connection was lost'));
    channel.onclose = lost;
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') lost(); };
    watch = setInterval(() => { if (Date.now() - heard > 30_000) lost(); }, 2000);
  });
  finished.catch(() => {}); // reported below
  channel.bufferedAmountLowThreshold = READ;
  const room = () => new Promise((resolve) => { channel.addEventListener('bufferedamountlow', resolve, { once: true }); });
  const send = async () => {
    for (const file of files) {
      channel.send(JSON.stringify({ type: 'file', name: file.name, size: file.size, mime: file.type }));
      for (let at = 0; at < file.size; at += READ) {
        const part = await file.slice(at, at + READ).arrayBuffer();
        for (let i = 0; i < part.byteLength; i += CHUNK) {
          if (channel.bufferedAmount > 4 * READ) await Promise.race([room(), finished]);
          channel.send(part.slice(i, i + CHUNK));
        }
      }
    }
  };
  try {
    await Promise.race([send(), finished]);
    await finished;
  } finally {
    clearInterval(watch);
    channel.onclose = null;
  }
}

export const decline = (offer) => tell(offer.from, { type: 'deny', t: offer.t });

/** Accepts an offer and resolves to the files. */
export function receiveFiles(offer, { progress }) {
  return busy(async () => {
    const pc = new RTCPeerConnection(ICE);
    try {
      const channel = pc.createDataChannel('files');
      channel.binaryType = 'arraybuffer';
      const files = collect(pc, channel, offer, progress);
      files.catch(() => {}); // reported below
      await hurry(async () => {
        const reply = nextMessage(offer.t, 75_000); // a page in the background may be slow to notice
        await tell(offer.from, { type: 'accept', t: offer.t, sdp: await describe(pc, await pc.createOffer()) });
        const answer = await reply;
        if (answer?.type !== 'answer') throw new Error(`${offer.name} has closed the page. Ask for it to be sent again`);
        await pc.setRemoteDescription(localOnly(answer.sdp));
      });
      await within(opened(channel), 25_000, NO_PATH);
      const received = await files;
      await new Promise((resolve) => { channel.addEventListener('close', resolve); setTimeout(resolve, 3000); }); // lets "done" get through
      return received;
    } finally {
      waiting.delete(offer.t);
      pc.close();
    }
  });
}

function collect(pc, channel, offer, progress) {
  return new Promise((resolve, reject) => {
    const files = [];
    let file = null;
    let total = 0;
    let told = 0;
    let finished = false;
    let watch = null;
    let heard = Date.now();
    const lost = () => { clearInterval(watch); if (!finished) reject(new Error('the connection was lost')); };
    const finishFile = () => {
      if (!file || file.got < file.size) return;
      files.push(new File([...file.blobs, ...file.parts], file.name, { type: file.mime }));
      file = null;
      if (files.length === offer.count) {
        finished = true;
        clearInterval(watch);
        channel.send(JSON.stringify({ type: 'got', bytes: total }));
        channel.send(JSON.stringify({ type: 'done' }));
        resolve(files);
      }
    };
    channel.onopen = () => { heard = Date.now(); watch = setInterval(() => { if (Date.now() - heard > 30_000) lost(); }, 2000); };
    channel.onmessage = ({ data }) => {
      heard = Date.now();
      if (finished) return;
      if (typeof data === 'string') {
        const m = JSON.parse(data);
        file = { name: String(m.name).split(/[\\/]/).pop() || 'file', size: Number(m.size), mime: String(m.mime), got: 0, parts: [], blobs: [], held: 0 };
      } else if (file) {
        file.parts.push(data);
        file.got += data.byteLength;
        file.held += data.byteLength;
        total += data.byteLength;
        // Browsers can move a Blob out of memory, which long videos need.
        if (file.held > 16 * READ) { file.blobs.push(new Blob(file.parts)); file.parts = []; file.held = 0; }
        if (total - told >= 4 * CHUNK) { told = total; channel.send(JSON.stringify({ type: 'got', bytes: total })); progress(total); }
      }
      finishFile();
    };
    channel.onclose = lost;
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') lost(); };
  });
}
