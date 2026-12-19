// Talks to the server to find devices, and straight to the other device to move files.

export const newToken = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

const OFFER_MS = 10 * 60_000;
const PAUSE_MS = 10 * 60_000; // how long a sender waits for a locked phone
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
const early = new Map(); // transfer id -> the latest message nobody was waiting for yet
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
      if (me.room && (document.hidden ? hooks.mayRunHidden() && (transfers || asked || hooks.listenHidden()) : true)) {
        asked = false;
        let messages = [];
        try { ({ messages } = await api('poll')); } catch { /* offline for a moment; try again */ }
        for (const m of messages) {
          if (Date.now() - m.at > OFFER_MS + 60_000) continue;
          try {
            if (m.type === 'offer') hooks.offer(m);
            else if (m.type === 'cancel' && !waiting.has(m.t)) hooks.cancel(m.t);
            else if (waiting.has(m.t)) waiting.get(m.t)(m);
            else early.set(m.t, m);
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
  if (early.has(t)) {
    const m = early.get(t);
    early.delete(t);
    return Promise.resolve(m);
  }
  return new Promise((resolve) => {
    const done = (m) => { clearTimeout(timer); if (waiting.get(t) === done) waiting.delete(t); resolve(m); };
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
 * A phone stops when it is locked; with `resumes`, it can come back and carry on.
 */
export function sendFiles(to, files, { resumes, asked, connecting, paused, progress }) {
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
      let answer = await reply;
      if (!answer) { leave(); throw new Error('there was no answer'); }

      for (;;) {
        if (answer.type !== 'accept') throw Object.assign(new Error('it was declined'), { declined: true });
        connecting();
        const again = nextMessage(t, 24 * 3600_000); // the phone asking to carry on
        const { sdp, n } = answer;
        pc = new RTCPeerConnection(ICE);
        const attempt = (async (link) => {
          const incoming = new Promise((resolve) => { link.ondatachannel = (e) => resolve(e.channel); });
          await link.setRemoteDescription(localOnly(sdp));
          await tell(to, { type: 'answer', t, n, sdp: await describe(link, await link.createAnswer()) });
          const channel = await within(incoming.then(opened), 25_000, NO_PATH);
          await stream(link, channel, files, progress, n !== undefined);
          return 'done';
        })(pc);
        attempt.catch(() => {}); // it also fails when replaced by the next one
        let next;
        try {
          next = await Promise.race([attempt, again]);
          if (next === 'done') return;
        } catch (err) {
          if (!resumes) throw err;
          pc.close();
          paused();
          next = await Promise.race([again, new Promise((resolve) => { setTimeout(resolve, PAUSE_MS, null); })]);
          if (!next) throw err;
        }
        pc.close();
        answer = next;
      }
    } finally {
      removeEventListener('pagehide', leave);
      waiting.delete(t);
      early.delete(t);
      pc?.close();
    }
  });
}

/** With `asks`, the other side first says what it already has. */
async function stream(pc, channel, files, progress, asks) {
  let tellHave;
  const have = new Promise((resolve) => { tellHave = resolve; });
  let confirmed = 0;
  let heard = Date.now();
  let watch;
  const finished = new Promise((resolve, reject) => {
    channel.onmessage = ({ data }) => {
      const m = JSON.parse(data);
      heard = Date.now();
      if (m.type === 'have') tellHave(m);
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
    const start = asks ? await Promise.race([have, finished]) : { files: 0, started: false, bytes: 0 };
    for (const [i, file] of files.entries()) {
      if (i < start.files) continue;
      const carryOn = i === start.files && start.started;
      if (!carryOn) channel.send(JSON.stringify({ type: 'file', name: file.name, size: file.size, mime: file.type }));
      for (let at = carryOn ? start.bytes : 0; at < file.size; at += READ) {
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

// iOS freezes a locked page unless it plays audio. A gap between ticks shows that it was frozen.
let lastTick = Date.now();
let lastGap = 0;
setInterval(() => { if (Date.now() - lastTick > 5000) lastGap = Date.now(); lastTick = Date.now(); }, 1000);
let lastHidden = 0;
document.addEventListener('visibilitychange', () => { if (document.hidden) lastHidden = Date.now(); });
const visible = () => new Promise((resolve) => {
  const look = () => { if (!document.hidden) { document.removeEventListener('visibilitychange', look); resolve(); } };
  document.addEventListener('visibilitychange', look);
  look();
});

/** Rejects once the page is back after it was frozen: the old connection is not worth waiting for. */
function returned() {
  const began = Date.now();
  let look;
  const promise = new Promise((resolve, reject) => {
    look = () => {
      if (document.hidden || (Date.now() - Math.max(lastTick, began) <= 5000 && lastGap <= Math.max(lastHidden, began))) return;
      lastTick = Date.now(); // this freeze has been dealt with
      reject(new Error('the connection was lost'));
    };
    document.addEventListener('visibilitychange', look);
  });
  promise.catch(() => {});
  return { promise, stop: () => document.removeEventListener('visibilitychange', look) };
}

/** Accepts an offer and resolves to the files. With `resumes`, it carries on after the phone was locked. */
export async function receiveFiles(offer, { resumes, resuming, progress }) {
  const state = { files: [], file: null, total: 0 }; // what has arrived so far
  for (;;) {
    const began = Date.now();
    try { return await receiveOnce(offer, state, progress, resumes); } catch (err) {
      if (!resumes || (!document.hidden && lastHidden < began)) throw err;
      await visible();
      resuming();
    }
  }
}
function receiveOnce(offer, state, progress, resumes) {
  return busy(async () => {
    const back = returned();
    const unlessBack = (work) => (resumes ? Promise.race([work, back.promise]) : work);
    const n = crypto.getRandomValues(new Uint32Array(1))[0];
    const pc = new RTCPeerConnection(ICE);
    try {
      const channel = pc.createDataChannel('files');
      channel.binaryType = 'arraybuffer';
      const files = collect(pc, channel, offer, state, progress);
      files.catch(() => {}); // reported below
      await hurry(async () => {
        const sdp = await describe(pc, await pc.createOffer());
        const until = Date.now() + 75_000; // a page in the background may be slow to notice
        let reply = nextMessage(offer.t, 75_000);
        await tell(offer.from, { type: 'accept', t: offer.t, n, sdp });
        let answer = await unlessBack(reply);
        while (answer?.type === 'answer' && answer.n !== n) { // meant for an earlier try
          reply = nextMessage(offer.t, Math.max(until - Date.now(), 0));
          answer = await unlessBack(reply);
        }
        if (answer?.type !== 'answer') throw new Error(`${offer.name} has closed the page. Ask for it to be sent again`);
        await pc.setRemoteDescription(localOnly(answer.sdp));
      });
      await unlessBack(within(opened(channel), 25_000, NO_PATH));
      const received = await unlessBack(files);
      await new Promise((resolve) => { channel.addEventListener('close', resolve); setTimeout(resolve, 3000); }); // lets "done" get through
      return received;
    } finally {
      back.stop();
      state.save?.(); // before the next try reads it
      waiting.delete(offer.t);
      pc.close();
    }
  });
}

function collect(pc, channel, offer, state, progress) {
  return new Promise((resolve, reject) => {
    const { files } = state;
    let { file, total } = state;
    let told = total;
    let finished = false;
    let watch = null;
    let heard = Date.now();
    const woke = () => { if (!document.hidden) heard = Math.min(heard, Date.now() - 26_000); }; // data must follow within seconds
    document.addEventListener('visibilitychange', woke);
    const stop = () => { clearInterval(watch); document.removeEventListener('visibilitychange', woke); };
    let over = false;
    const lost = () => {
      if (over) return;
      over = true;
      if (!finished) Object.assign(state, { file, total });
      channel.onmessage = null; // whatever comes later is sent again
      stop();
      if (!finished) reject(new Error('the connection was lost'));
    };
    const finishFile = () => {
      if (!file || file.got < file.size) return;
      files.push(new File([...file.blobs, ...file.parts], file.name, { type: file.mime }));
      file = null;
      if (files.length === offer.count) {
        finished = true;
        stop();
        channel.send(JSON.stringify({ type: 'got', bytes: total }));
        channel.send(JSON.stringify({ type: 'done' }));
        resolve(files);
      }
    };
    channel.onopen = () => {
      heard = Date.now();
      channel.send(JSON.stringify({ type: 'have', files: files.length, started: !!file, bytes: file?.got ?? 0 }));
      watch = setInterval(() => { if (Date.now() - heard > 30_000) lost(); }, 2000);
    };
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
    state.save = lost;
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') lost(); };
  });
}
