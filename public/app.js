import { qrcode } from './vendor/qrcode.mjs';
import { me, saveMe, newToken, api, sayAway, startPolling, stopPolling, check, sendFiles, receiveFiles, decline } from './net.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props) => Object.assign(document.createElement(tag), props);
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

const ua = navigator.userAgent;
const type = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? (/Mobile/.test(ua) ? 'Android phone' : 'Android tablet')
  : /Mac/.test(ua) ? (navigator.maxTouchPoints > 1 ? 'iPad' : 'Mac') : /Windows/.test(ua) ? 'Windows PC' : 'Computer';
const kind = /phone/i.test(type) ? 'phone' : /iPad|tablet/.test(type) ? 'tablet' : 'computer';
const onApple = /iPhone|iPad/.test(type);
const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
const guess = kind === 'computer' && browser ? `${type} (${browser})` : type; // two browsers on one computer are two devices
const installed = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
const calm = matchMedia('(prefers-reduced-motion: reduce)');
const extension = (name) => (/\.([^.]{1,5})$/.exec(name)?.[1] ?? 'file').toUpperCase();
const sizeText = (n) => (n < 1e6 ? Math.ceil(n / 1e3) + ' KB' : n < 1e9 ? (n / 1e6).toFixed(1) + ' MB' : (n / 1e9).toFixed(2) + ' GB');
const count = (n) => (n === 1 ? '1 file' : n + ' files');
const sentence = (text) => text[0].toUpperCase() + text.slice(1);

const icon = (paths) => `<svg class="glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const ICONS = {
  phone: icon('<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>'),
  tablet: icon('<rect x="4.5" y="2.5" width="15" height="19" rx="2.5"/><path d="M11 18.5h2"/>'),
  server: icon('<rect x="3.5" y="4" width="17" height="7" rx="2"/><rect x="3.5" y="13" width="17" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>'),
  computer: icon('<rect x="4" y="4.5" width="16" height="11" rx="2"/><path d="M2 19h20"/>'),
};

// --- Motion ---
function animate(node, frames, options) {
  if (!calm.matches) return node.animate(frames, { easing: 'cubic-bezier(.2, .8, .3, 1)', ...options });
}
/** A ring that spreads from a point, or closes in on it. */
function wave(x, y, size, { inward = false, delay = 0, duration = 900 } = {}) {
  if (calm.matches) return;
  const node = el('div', { className: 'wave' });
  $('stage').insertBefore(node, $('devices'));
  const at = `translate(${x}px, ${y}px)`;
  const frames = [{ transform: `${at} scale(.2)`, opacity: .9 }, { transform: `${at} scale(${size / 100})`, opacity: 0 }];
  if (inward) frames.reverse();
  animate(node, frames, { duration, delay }).onfinish = () => node.remove();
}
/** Follows a pointer and reports its speed (px/s) on release, so motion carries on from the finger. */
function track(node, { start, move, end }) {
  let id = null;
  let origin;
  let samples;
  const speed = () => {
    const last = samples.at(-1);
    const first = samples.find((s) => last.t - s.t < 90);
    const dt = (last.t - first.t) / 1000;
    if (dt < .008 || performance.now() - last.t > 90) return [0, 0];
    return [(last.x - first.x) / dt, (last.y - first.y) / dt];
  };
  node.addEventListener('pointerdown', (e) => {
    if (id !== null || e.button || start?.(e) === false) return;
    id = e.pointerId;
    origin = [e.clientX, e.clientY];
    samples = [{ x: e.clientX, y: e.clientY, t: performance.now() }];
  });
  node.addEventListener('pointermove', (e) => {
    if (e.pointerId !== id) return;
    samples.push({ x: e.clientX, y: e.clientY, t: performance.now() });
    if (samples.length > 20) samples.shift();
    const [dx, dy] = [e.clientX - origin[0], e.clientY - origin[1]];
    // Capturing only after movement lets taps reach buttons inside.
    if (!node.hasPointerCapture(id) && Math.hypot(dx, dy) > 6) node.setPointerCapture(id);
    move(dx, dy);
  });
  const finish = (e) => {
    if (e.pointerId !== id) return;
    id = null;
    const cancelled = e.type !== 'pointerup';
    const [vx, vy] = cancelled ? [0, 0] : speed();
    end(e.clientX - origin[0], e.clientY - origin[1], vx, vy, cancelled);
  };
  node.addEventListener('pointerup', finish);
  node.addEventListener('pointercancel', finish);
}

// --- Stage layout ---
const devices = new Map(); // id -> device, kept between refreshes so progress survives
const home = { x: 0, y: 0, reach: 0 };

function layout() {
  const { clientWidth: w, clientHeight: h } = $('stage');
  const cardHeight = clamp(h * .22, 96, 200);
  const cardWidth = cardHeight * .8;
  home.x = w / 2;
  home.y = h - 112 - cardHeight / 2;
  home.reach = Math.max(home.y - 132, 120);
  Object.assign($('deck').style, {
    width: cardWidth + 'px', height: cardHeight + 'px', left: home.x - cardWidth / 2 + 'px', top: home.y - cardHeight / 2 + 'px',
  });

  const all = [...devices.values()];
  const closest = cardHeight / 2 + 76;
  const arcFor = (part) => {
    const r = Math.max(home.reach * part, closest);
    const widest = Math.min(Math.asin(clamp((w / 2 - 62) / r, 0, 1)), 1);
    return { r, widest, room: Math.floor((2 * widest * r) / 112) + 1 };
  };
  const plans = [[.78], [.54, 1], [.42, .71, 1]].map((parts) => parts.map(arcFor));
  const arcs = plans.find((p) => p.reduce((n, a) => n + a.room, 0) >= all.length) ?? plans.at(-1);
  let next = 0;
  arcs.forEach(({ r, widest, room }, i) => {
    const left = all.length - next;
    const here = i === arcs.length - 1 ? left : Math.min(room, Math.ceil(left / (arcs.length - i)));
    const gap = here > 1 ? Math.min((2 * widest) / (here - 1), 190 / r) : 0;
    for (let n = 0; n < here; n++) {
      const angle = (n - (here - 1) / 2) * gap;
      all[next++].moveTo(home.x + Math.sin(angle) * r, home.y - Math.cos(angle) * r);
    }
  });

  $('arcs').innerHTML = [.28, .54, .78, 1, 1.26, 1.54]
    .map((part, i) => `<circle cx="${home.x}" cy="${home.y}" r="${home.reach * part}" stroke-width="${2.5 - i * .3}" opacity="${.9 - i * .13}"/>`).join('');
  const wedge = `conic-gradient(from -70deg at ${home.x}px ${home.y}px, transparent, #000 25deg, #000 115deg, transparent 140deg)`;
  $('arcs').style.webkitMaskImage = $('arcs').style.maskImage = wedge;
}
addEventListener('resize', layout);

// --- Devices ---
function createDevice(info) {
  const node = el('button', { className: 'device' });
  node.innerHTML = `<div class="bubble">${ICONS[info.kind] ?? ICONS.computer}<svg class="check" viewBox="0 0 24 24" aria-hidden="true"><path pathLength="1" d="M5 12.5l4.5 4.5L19 7.5"/></svg><svg class="ring" viewBox="0 0 84 84" aria-hidden="true"><circle pathLength="1" cx="42" cy="42" r="39"/></svg></div><strong></strong><small></small>`;
  const [bubble, title, note] = node.children;
  node.style.transform = `translate(${home.x}px, ${home.y}px) scale(0)`;
  node.style.opacity = 0;

  const device = { node, info, x: 0, y: 0, busy: false, unsent: [] };
  const queue = []; // batches of files
  let resetTimer;
  const idle = () => (!device.info.awake ? 'Asleep' : device.info.near ? 'Nearby' : '');
  const look = (state, text) => {
    clearTimeout(resetTimer);
    node.classList.remove('waiting', 'sending', 'sent', 'failed');
    if (state) node.classList.add(state);
    note.textContent = text;
  };
  const rest = (ms) => { resetTimer = setTimeout(() => look('', idle()), ms); };
  device.moveTo = (x, y) => {
    Object.assign(device, { x, y });
    node.offsetWidth; // a new device starts at the deck and springs out to its place
    node.style.transform = `translate(${x}px, ${y}px)`;
    node.style.opacity = '';
  };
  device.update = (next) => {
    device.info = next;
    if (title.textContent !== next.name) title.textContent = next.name;
    node.classList.toggle('asleep', !next.awake);
    if (['', 'Asleep', 'Nearby'].includes(note.textContent)) note.textContent = idle();
  };
  device.catch = () => {
    animate(bubble, [1.22, .82, 1.12, 1].map((s) => ({ transform: `scale(${s})` })), { duration: 520 });
    wave(device.x, device.y, 110, { duration: 650 });
  };
  device.celebrate = (text) => {
    look('sent', text);
    navigator.vibrate?.(30);
    wave(device.x, device.y, 150);
    animate(bubble, [.8, 1.18, 1].map((s) => ({ transform: `scale(${s})` })), { duration: 500 });
    rest(5000);
  };
  /** Shows bytes moving to or from this device. */
  device.progress = (moved, total, label) => {
    const part = total ? moved / total : 1;
    node.style.setProperty('--progress', part);
    if (!node.classList.contains('sending')) look('sending', '');
    note.textContent = Math.floor(part * 100) + '%';
    meter.report(device, label, moved, total);
  };
  device.stopProgress = () => { meter.stop(device); node.style.setProperty('--progress', 0); if (node.classList.contains('sending')) look('', idle()); };

  device.send = async (files) => {
    queue.push(files);
    if (device.busy) return;
    device.busy = true;
    device.unsent = [];
    while (queue.length) await sendBatch(queue.shift());
    device.busy = false;
  };
  async function sendBatch(files) {
    const { name } = device.info;
    const total = files.reduce((n, f) => n + f.size, 0);
    const row = logSent(files, name);
    look('waiting', 'Asking…');
    row(`Asking ${name}…`);
    try {
      await sendFiles(device.info.id, files, {
        resumes: ['phone', 'tablet'].includes(device.info.kind),
        paused() {
          device.stopProgress();
          look('waiting', 'Paused');
          row(`Paused. Open WiFi Drop on ${name} to carry on`);
          say(`Paused: ${name} was locked or lost the connection. Open WiFi Drop there to carry on, and keep this page open.`, 10 * 60_000);
        },
        asked(alerted) {
          const unseen = !alerted && !device.info.awake;
          note.textContent = unseen ? 'Not open' : 'Asking…';
          row(`Waiting for ${name} to accept`);
          say(unseen ? `${name} is locked or closed and has no alerts on. Open WiFi Drop there, and keep this page open.` : `Waiting for ${name} to accept. Keep this page open.`, 10 * 60_000);
        },
        connecting() {
          say(`${name} accepted`, 4000);
          look('waiting', 'Connecting…');
          row(`Connecting to ${name}…`);
        },
        progress(moved) {
          device.progress(moved, total, `Sending to ${name}`);
          row(`Sending to ${name} · ${total ? Math.floor((moved / total) * 100) : 100}%`, '', total ? moved / total : 1);
        },
      });
      device.stopProgress();
      await device.landing; // a fast transfer can finish before the cards arrive
      device.celebrate('Received');
      row(`Received by ${name}`, 'done');
      say(`${name} received ${files.length === 1 ? files[0].name : count(files.length)}`, 5000);
    } catch (err) {
      device.stopProgress();
      row(err.declined ? `Declined by ${name}` : `Not sent to ${name}: ${err.message}`, 'lost');
      say(err.declined ? `${name} declined` : `Not sent: ${err.message}.`, 10_000);
      look('failed', err.declined ? 'Declined' : 'Tap to retry');
      if (err.declined) rest(6000); else device.unsent = files;
      animate(bubble, [0, -9, 9, -6, 6, 0].map((x) => ({ transform: `translateX(${x}px)` })), { duration: 420 });
    }
  }
  node.onclick = () => {
    if (deck.files.length) throwTo(device);
    else if (device.unsent.length) device.send(device.unsent);
    else pick(device);
  };
  return device;
}

/** Adds a line to the Sent list. Returns a function that updates it. */
function logSent(files, to) {
  const line = el('li', { textContent: files.length === 1 ? files[0].name : `${files[0].name} and ${files.length - 1} more` });
  const text = el('small');
  const bar = el('progress', { max: 1, value: 0, hidden: true, ariaLabel: `Sending to ${to}` });
  line.append(text, bar);
  $('sent').prepend(line);
  $('sent-section').hidden = $('open-inbox').hidden = false;
  return (message, className = '', part = null) => {
    text.textContent = message;
    line.className = className;
    bar.hidden = part === null;
    if (part !== null) bar.value = part;
  };
}

/** The line above the status: how far, how fast and how long. */
const meter = {
  active: new Map(), // device -> { label, moved, total }
  samples: [],
  moved: 0,
  report(device, label, moved, total) {
    this.moved += Math.max(moved - (this.active.get(device)?.moved ?? 0), 0);
    this.active.set(device, { label, moved, total });
    const now = performance.now();
    this.samples.push([now, this.moved]);
    while (now - this.samples[0][0] > 3000) this.samples.shift();
    if (now - (this.drawn ?? 0) < 200) return;
    this.drawn = now;
    const all = [...this.active.values()];
    const sum = (key) => all.reduce((n, a) => n + a[key], 0);
    const [since, before] = this.samples[0];
    const speed = now - since > 400 ? (this.moved - before) / ((now - since) / 1000) : 0;
    const parts = [all.length === 1 ? label : `${all.length} transfers`, `${Math.floor((sum('moved') / sum('total')) * 100)}%`];
    if (speed) {
      const seconds = Math.ceil((sum('total') - sum('moved')) / speed);
      parts.push(`${(speed / 1e6).toFixed(1)} MB/s`, seconds < 60 ? `${seconds} s left` : `${Math.ceil(seconds / 60)} min left`);
    }
    $('live').textContent = parts.join(' · ');
    $('live').hidden = $('bar').hidden = false;
    $('bar').value = sum('total') ? sum('moved') / sum('total') : 1;
  },
  stop(device) {
    this.active.delete(device);
    if (this.active.size) return;
    this.samples = [];
    this.drawn = 0;
    $('live').hidden = $('bar').hidden = true;
  },
};

/**
 * Whether files from a device are taken without asking. Scanning its code is enough. A phone also trusts the devices
 * it remembers, as its Home Screen app can lose the scan, and nothing is stored there until the person taps Save.
 */
const trusts = (id) => !me.ask?.includes(id) && (!!me.trusted?.includes(id) || (kind !== 'computer' && devices.get(id)?.info.near === false));
function setTrust(id, on) {
  const others = (list) => (list ?? []).filter((other) => other !== id);
  saveMe({ trusted: on ? [...others(me.trusted), id] : others(me.trusted), ask: on ? others(me.ask) : [...others(me.ask), id] });
}

let offline = false;
let alertsOn = null; // not known yet
function showDevices(list) {
  const current = new Set(list.map((d) => d.id));
  let changed = false;
  for (const [id, device] of devices) {
    if (current.has(id) || device.busy) continue;
    devices.delete(id);
    changed = true;
    device.node.style.transform += ' scale(0)';
    device.node.style.opacity = 0;
    setTimeout(() => device.node.remove(), 400);
  }
  for (const info of list) {
    if (!devices.has(info.id)) {
      devices.set(info.id, createDevice(info));
      $('devices').append(devices.get(info.id).node);
      changed = true;
    }
    devices.get(info.id).update(info);
  }
  if (changed) layout();
  if (!list.length && !document.hidden) for (const delay of [0, 350]) wave(home.x, home.y, home.reach * 1.2, { duration: 1800, delay });
  const remembered = list.filter((d) => !d.near);
  $('leave').hidden = !remembered.length;
  $('members').replaceChildren(...remembered.map(({ id, name }) => {
    const line = el('li');
    const button = el('button', { className: 'pill', textContent: 'Remove', ariaLabel: `Remove ${name}` });
    button.onclick = async () => { button.disabled = true; setTrust(id, false); await api('forget', { target: id }).catch(() => {}); refresh(); };
    const trusted = trusts(id);
    const trust = el('button', { className: 'pill', textContent: trusted ? 'Ask first' : 'Always accept', ariaLabel: `${trusted ? 'Ask before taking' : 'Always accept'} files from ${name}` });
    trust.onclick = () => { setTrust(id, !trusted); refresh(); };
    line.append(el('div', { textContent: name }), trust, button);
    return line;
  }));
}
async function refresh() {
  try {
    showDevices((await api('hello')).devices);
    offline = false;
  } catch (err) {
    if (err.status === 410) return leaveGroup();
    offline = true;
  }
  updateStatus();
}

$('scan').onclick = async () => {
  $('scan').disabled = true;
  say('Scanning this Wi-Fi…', 10_000);
  for (const delay of [0, 300, 600]) wave(home.x, home.y, home.reach * 1.2, { duration: 1500, delay });
  await Promise.all([refresh(), new Promise((resolve) => { setTimeout(resolve, 1400); })]);
  $('scan').disabled = false;
  const here = [...devices.values()].filter(({ info }) => info.awake).length;
  say(offline ? 'No internet connection.' : here ? `${here === 1 ? '1 device is' : `${here} devices are`} ready` : 'No other device has WiFi Drop open', 5000);
};

let notice = '';
let noticeTimer;
function updateStatus() {
  const text = notice || (offline ? 'No internet connection. Retrying…'
    : !devices.size ? 'Looking for devices on this Wi-Fi…'
    : deck.files.length ? 'Flick them at a device' : 'Pick something to send');
  if ($('status').textContent !== text) $('status').textContent = text;
  $('nudge').hidden = alertsOn !== false || !devices.size || deck.files.length > 0 || !!notice;
  $('open-add').hidden = offline || deck.files.length > 0;
}
function say(text, ms) {
  notice = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice = ''; updateStatus(); }, ms);
  updateStatus();
}

// --- The deck: the chosen files, as cards you throw ---
const FAN = [[0, 0, -3], [15, -3, 7], [-17, 1, -11], [24, 4, 14]]; // x, y, degrees
const FOLLOW = [0, 30, 19, 13]; // lower cards trail behind the finger
const deck = { files: [], cards: [], x: 0, y: 0, vx: 0, vy: 0, mode: 'rest', spread: 1, target: null };
let frame = 0;
let lastTime = 0;

function fillDeck(files) {
  deck.target?.land();
  for (const card of deck.cards) if (card.preview) URL.revokeObjectURL(card.preview);
  Object.assign(deck, { files, x: 0, y: 0, vx: 0, vy: 0, mode: 'rest', target: null, spread: 1 });
  $('stage').classList.remove('moving');
  deck.cards = (files.length ? files.slice(0, 4) : [null, null, null]).map((file, i) => {
    const node = el('div', { className: file ? 'card' : 'card blank' });
    const face = el('div', { className: 'face' });
    node.style.zIndex = 5 - i;
    const card = { node, face, x: 0, y: 0 };
    if (!file) face.innerHTML = i ? '' : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
    else if (file.type.startsWith('image/')) {
      card.preview = URL.createObjectURL(file);
      const image = el('img', { src: card.preview, alt: '' });
      image.onerror = () => face.replaceChildren(el('span', { textContent: extension(file.name) }));
      face.append(image);
    } else face.append(el('span', { textContent: extension(file.name) }));
    node.append(face);
    return card;
  });
  $('deck').replaceChildren(...deck.cards.map((c) => c.node));
  if (files.length) $('deck').append(el('div', { id: 'count', textContent: files.length }));
  $('deck').setAttribute('aria-label', files.length ? `${count(files.length)} ready. Choose a device, or add more` : 'Choose photos or files');
  $('clear').hidden = !files.length;
  deck.cards.forEach(({ face }, i) => animate(face, files.length
    ? [{ transform: `translate(${i % 2 ? 120 : -120}px, 300px) rotate(${i % 2 ? 40 : -40}deg)` }, { transform: 'none' }]
    : [{ transform: 'scale(.4)', opacity: 0 }, { transform: 'none', opacity: 1 }],
  { duration: 620, delay: (deck.cards.length - 1 - i) * 70, easing: 'cubic-bezier(.2, 1.25, .4, 1)', fill: 'backwards' }));
  draw(0);
  updateStatus();
}

function draw(dt) {
  const { target } = deck;
  const open = deck.mode === 'drag' ? .45 : deck.mode === 'throw' ? 0 : 1;
  deck.spread += (open - deck.spread) * (1 - Math.exp(-dt * 14));
  const tilt = clamp(deck.vx * .018, -16, 16);
  deck.cards.forEach((card, i) => {
    const follow = i ? 1 - Math.exp(-dt * FOLLOW[i]) : 1;
    card.x += (deck.x - card.x) * follow;
    card.y += (deck.y - card.y) * follow;
    let scale = deck.mode === 'drag' ? 1.04 : 1;
    if (target) {
      const left = Math.hypot(target.dx - card.x, target.dy - card.y);
      scale = clamp(.12 + (left / target.distance) * 1.1, .12, 1);
      card.landed ||= left < 24;
      card.node.style.opacity = card.landed ? 0 : 1;
    }
    const [x, y, turn] = FAN[i];
    card.node.style.transform = `translate(${card.x + x * deck.spread}px, ${card.y + y * deck.spread}px) rotate(${turn * deck.spread + tilt}deg) scale(${scale})`;
  });
}

function tick(now) {
  frame = 0;
  if (deck.mode === 'rest') return;
  const dt = clamp((now - lastTime) / 1000, 0, .032);
  lastTime = now;
  if (deck.mode === 'drag') deck.vx *= Math.exp(-dt * 8); // tilt settles when the finger stops
  else {
    const [toX, toY] = deck.target ? [deck.target.dx, deck.target.dy] : [0, 0];
    const [stiffness, damping] = deck.target ? [150, 23] : [260, 19];
    for (let i = 0; i < 4; i++) { // small steps keep the spring stable on slow frames
      const h = dt / 4;
      deck.vx += ((toX - deck.x) * stiffness - deck.vx * damping) * h;
      deck.vy += ((toY - deck.y) * stiffness - deck.vy * damping) * h;
      deck.x += deck.vx * h;
      deck.y += deck.vy * h;
    }
  }
  draw(dt);

  if (deck.mode === 'throw') {
    const { target } = deck;
    if (!target.caught && deck.cards[0].landed) { target.caught = true; target.device.catch(); target.land(); }
    if (deck.cards.every((c) => c.landed) || now - target.since > 1300) return fillDeck([]);
  }
  if (deck.mode === 'spring' && Math.hypot(deck.x, deck.y) < .3 && Math.hypot(deck.vx, deck.vy) < 4
    && deck.cards.every((c) => Math.hypot(c.x, c.y) < .5) && deck.spread > .99) {
    deck.mode = 'rest';
    $('stage').classList.remove('moving');
    return;
  }
  frame = requestAnimationFrame(tick);
}
function run() {
  if (frame) return;
  lastTime = performance.now();
  frame = requestAnimationFrame(tick);
}

/** The device a movement points at: the one under the card, or else the closest by angle. */
function aimedAt(dx, dy) {
  const all = [...devices.values()];
  const under = all.find((d) => Math.hypot(d.x - home.x - deck.x, d.y - home.y - deck.y) < 70);
  if (under || Math.hypot(dx, dy) < 24) return under;
  let best;
  let smallest = all.length === 1 ? 1.2 : .6; // radians
  for (const d of all) {
    const [x, y] = [d.x - home.x, d.y - home.y];
    const angle = Math.abs(Math.atan2(dx * y - dy * x, dx * x + dy * y));
    // Devices can line up on different arcs; a hair's difference goes to the nearer one.
    if (angle < smallest - .02) { smallest = angle; best = d; }
  }
  return best;
}
function highlight(device) {
  for (const d of devices.values()) d.node.classList.toggle('aim', d === device);
  $('stage').classList.toggle('aiming', !!device);
}

function throwTo(device) {
  if (deck.mode === 'throw' || !deck.files.length) return;
  highlight(null);
  let land;
  if (!calm.matches) device.landing = new Promise((resolve) => {
    land = resolve;
    setTimeout(resolve, 1500); // animations pause while the page is in the background
  });
  device.send(deck.files); // starts now; the animation never holds up the transfer
  if (calm.matches) return fillDeck([]);
  const dx = device.x - home.x;
  const dy = device.y - home.y;
  deck.target = { device, land, dx, dy, distance: Math.max(Math.hypot(dx - deck.x, dy - deck.y), 1), since: performance.now() };
  deck.mode = 'throw';
  $('clear').hidden = true;
  $('stage').classList.add('moving');
  for (const delay of [0, 130]) wave(home.x, home.y, home.reach * 1.3, { delay });
  run();
}

let dragged = false;
track($('deck'), {
  start() {
    if (deck.mode === 'throw') return false;
    dragged = false;
    deck.grab = [deck.x, deck.y];
  },
  move(dx, dy) {
    if (!dragged && Math.hypot(dx, dy) < 6) return;
    dragged = true;
    const now = performance.now();
    const x = deck.grab[0] + dx;
    const y = deck.grab[1] + dy;
    if (deck.mode === 'drag') {
      const vx = clamp((x - deck.x) / Math.max(now - deck.moved, 4) * 1000, -1500, 1500);
      deck.vx += (vx - deck.vx) * .25;
    }
    Object.assign(deck, { x, y, moved: now, mode: 'drag' });
    $('stage').classList.add('moving');
    highlight(aimedAt(x, y));
    run();
  },
  end(dx, dy, vx, vy, cancelled) {
    if (!dragged) return;
    const flicked = Math.hypot(vx, vy) > 350;
    const device = cancelled ? null : flicked ? aimedAt(vx, vy) : aimedAt(deck.x, deck.y);
    const near = device && Math.hypot(device.x - home.x - deck.x, device.y - home.y - deck.y) < 70;
    const hit = device && (flicked || near || Math.hypot(deck.x, deck.y) > home.reach * .4);
    highlight(null);
    Object.assign(deck, { vx, vy, mode: 'spring' });
    if (hit && deck.files.length) return throwTo(device);
    run();
    if (hit) pick(device);
  },
});
$('deck').ondragstart = (e) => e.preventDefault();
$('deck').onclick = (e) => {
  if (dragged && e.detail) return; // the end of a drag, not a tap
  if (deck.mode !== 'throw') pick(null);
};
$('clear').onclick = () => fillDeck([]);

let pickedFor = null;
function pick(device) { pickedFor = device; $('files').click(); }
function choose(files, device) {
  if (!files.length) return;
  fillDeck([...(deck.mode === 'throw' ? [] : deck.files), ...files]);
  // Chosen from a device: show the cards landing, then send them on their way.
  if (device) setTimeout(() => throwTo(device), calm.matches ? 0 : 750);
}
$('files').onchange = (e) => { const files = [...e.target.files]; e.target.value = ''; choose(files, pickedFor); };

const deviceAt = (node) => [...devices.values()].find((d) => d.node.contains(node));
addEventListener('dragover', (e) => { e.preventDefault(); highlight(deviceAt(e.target)); });
addEventListener('drop', (e) => { e.preventDefault(); highlight(null); choose([...e.dataTransfer.files], deviceAt(e.target)); });

// --- Cards: swipe right for yes, left for no ---
const pile = []; // the first is on top
let returnFocus;

/** Drops in a card. `art` is an element or short text. Returns a way to take it back. */
function dropCard({ art, title, detail, yes, no, onYes, onNo }) {
  const node = el('article', { className: 'arrival' });
  const picture = el('div', { className: 'art' });
  picture.append(art);
  const about = el('div', { className: 'about', textContent: title });
  about.append(el('small', { textContent: detail }));
  const yesStamp = el('div', { className: 'stamp save', textContent: yes });
  const noStamp = el('div', { className: 'stamp later', textContent: no });
  node.append(picture, about, yesStamp, noStamp);

  const item = { node, yes, no, gone: false };
  const place = (x, y) => {
    node.style.transform = `translate(${x}px, ${y}px) rotate(${x * .055}deg)`;
    yesStamp.style.opacity = clamp((x - 20) / 90, 0, 1);
    noStamp.style.opacity = clamp((-x - 20) / 90, 0, 1);
  };
  const remove = () => { item.gone = true; pile.splice(pile.indexOf(item), 1); stack(); };
  item.leave = (agreed, x = 0, y = 0, speed = 0) => {
    if (item.gone) return;
    (agreed ? onYes : onNo)(); // first, while the browser still counts this as the person's action
    remove();
    node.style.transition = 'none';
    node.style.zIndex = 99;
    place(x, y);
    (agreed ? yesStamp : noStamp).style.opacity = 1;
    const side = agreed ? 1 : -1;
    const out = innerWidth / 2 + 300;
    const motion = animate(node, [{ transform: node.style.transform }, { transform: `translate(${side * out}px, ${y * 1.6}px) rotate(${side * 28}deg)` }],
      { duration: clamp((out / Math.max(Math.abs(speed), 1)) * 1000, 220, 420), easing: 'cubic-bezier(.3, .5, .6, 1)', fill: 'forwards' });
    const finish = () => { node.remove(); closeCards(); };
    if (motion) motion.onfinish = finish; else finish();
    setTimeout(finish, 600); // animations pause while the page is in the background
  };
  track(node, {
    start() { if (item.gone || pile[0] !== item) return false; node.style.transition = 'none'; },
    move: (dx, dy) => place(dx, dy * .5),
    end(dx, dy, vx) {
      const side = Math.abs(vx) > 450 ? Math.sign(vx) : Math.abs(dx) > 110 ? Math.sign(dx) : 0;
      if (side && side === Math.sign(dx)) return item.leave(side > 0, dx, dy * .5, vx);
      place(0, 0);
      stack();
    },
  });
  pile.push(item);
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  if ($('arrivals').hidden) {
    returnFocus = document.activeElement;
    $('arrivals').hidden = false;
    $('save').focus({ preventScroll: true });
  }
  $('pile').append(node);
  stack();
  animate(node, [{ transform: 'translateY(-110vh) rotate(-14deg)' }, { transform: node.style.transform }], { duration: 750, easing: 'cubic-bezier(.2, 1.15, .35, 1)' });
  return () => { if (!item.gone) { remove(); node.remove(); closeCards(); } };
}
function stack() {
  pile.forEach(({ node }, i) => {
    const depth = Math.min(i, 3);
    node.style.transition = 'transform .45s var(--spring), opacity .3s';
    node.style.transform = `translateY(${depth * 30}px) scale(${1 - depth * .055})`;
    node.style.opacity = i > 2 ? 0 : 1;
    node.style.zIndex = 50 - depth;
  });
  if (pile[0]) { $('save').textContent = pile[0].yes; $('later').textContent = pile[0].no; }
}
function closeCards() {
  if (pile.length || $('arrivals').hidden) return;
  $('arrivals').hidden = true;
  returnFocus?.focus?.({ preventScroll: true });
}
$('save').onclick = () => pile[0]?.leave(true);
$('later').onclick = () => pile[0]?.leave(false);
addEventListener('keydown', (e) => {
  if ($('arrivals').hidden) return;
  if (e.key === 'ArrowRight') pile[0]?.leave(true);
  if (e.key === 'ArrowLeft') pile[0]?.leave(false);
  if (e.key === 'Tab') { e.preventDefault(); $(document.activeElement === $('save') ? 'later' : 'save').focus(); }
});

// --- Receive ---
const offers = new Map(); // transfer id -> takes its card back
// Unanswered offers outlive the page, so that closing the app does not lose them.
const openOffers = () => JSON.parse(localStorage.offers ?? '{}');
function rememberOffer(t, offer) {
  const all = openOffers();
  if (offer) all[t] = offer; else delete all[t];
  localStorage.offers = JSON.stringify(all);
}
function onOffer(offer) {
  if (offers.has(offer.t)) return;
  rememberOffer(offer.t, offer);
  const clear = async () => {
    const reg = await navigator.serviceWorker?.getRegistration();
    for (const n of await reg?.getNotifications({ tag: offer.t }) ?? []) n.close();
  };
  wave(home.x, home.y, home.reach * 1.3, { inward: true, duration: 600 });
  if (offer.accepted || trusts(offer.from)) {
    offers.set(offer.t, () => {});
    clear();
    accept(offer);
    return;
  }
  navigator.vibrate?.(200);
  if (document.hidden) document.title = `${offer.name} wants to send files`;
  const more = offer.count > offer.names.length ? ` and ${offer.count - offer.names.length} more` : '';
  offers.set(offer.t, dropCard({
    art: offer.count === 1 ? extension(offer.names[0]) : String(offer.count),
    title: `${offer.name} wants to send you ${count(offer.count)}`,
    detail: `${offer.names.join(', ')}${more} · ${sizeText(offer.size)}`,
    yes: 'Accept', no: 'Decline',
    onYes: () => { clear(); accept(offer); },
    onNo: () => { clear(); rememberOffer(offer.t); decline(offer).catch(() => {}); },
  }));
}
function onCancel(t) {
  rememberOffer(t);
  offers.get(t)?.();
  offers.delete(t);
}
async function accept(offer) {
  // If the app is closed before everything has arrived, it starts again when it is opened.
  rememberOffer(offer.t, kind === 'computer' ? null : { ...offer, at: Date.now(), accepted: true });
  let lingering;
  const rest = stayAwake(offer.name); // first, while this still counts as the person's tap
  const device = devices.get(offer.from);
  say(`Connecting to ${offer.name}…`, 90_000);
  let shown = -1;
  try {
    const files = await receiveFiles(offer, {
      resumes: kind !== 'computer',
      resuming() { say(`Carrying on with ${offer.name}…`, 90_000); },
      progress(moved) {
        const percent = offer.size ? Math.floor((moved / offer.size) * 100) : 100;
        if (kind !== 'computer' && percent !== shown) lockScreen(`Receiving ${shown = percent}%`, offer.name, percent / 100);
        say(kind === 'computer' ? `Receiving from ${offer.name}. Keep this page open.` : 'You can lock the phone, but keep the app open', 5000); (device ?? meter.nobody).progress(moved, offer.size, kind === 'computer' ? `From ${offer.name}` : 'Receiving');
      },
    });
    say(`${count(files.length)} from ${offer.name}`, 5000);
    if (kind !== 'computer') await shelf('readwrite', (s) => s.put({ t: offer.t, files, from: offer.name, at: Date.now() }, offer.t)).catch((err) => console.warn('Not kept:', err));
    if (kind !== 'computer' && document.hidden) {
      lockScreen('Received. Open WiFi Drop to save', offer.name, 1);
      if (canAlert && Notification.permission === 'granted') {
        const what = files.length === 1 ? files[0].name : count(files.length);
        await (await worker)?.showNotification(`${what} has arrived`, { body: 'Tap to save it', tag: offer.t, icon: '/icon-192.png', badge: '/icon-192.png' }).catch((err) => console.warn('No notification:', err));
      }
      lingering = new Promise((resolve) => { setTimeout(resolve, 4000); }); // the phone may freeze this page once the sound stops
    }
    keep(files, offer.name, offer.t);
  } catch (err) {
    say(`${sentence(err.message)}.`, 12_000);
  } finally {
    if (lingering) lingering.then(rest); else rest();
    rememberOffer(offer.t);
    (device ?? meter.nobody).stopProgress();
  }
}
// Someone who has left the group can still finish sending.
meter.nobody = { progress(...args) { meter.report(meter.nobody, args[2], args[0], args[1]); }, stopProgress() { meter.stop(meter.nobody); } };

// --- Receiving while a phone is locked ---
/** What the lock screen shows in place of a song. */
function lockScreen(title, from, part = 0) {
  try {
    navigator.mediaSession.metadata = new MediaMetadata({ title, artist: `From ${from}`, album: 'WiFi Drop', artwork: [{ src: '/icon-512.png', sizes: '512x512', type: 'image/png' }] });
    navigator.mediaSession.setPositionState({ duration: 100, position: Math.min(part * 100, 100), playbackRate: .001 });
  } catch { /* not supported: there is only the notification at the end */ }
}
/** Plays a sound nobody can hear, as a phone lets a locked page run only while it plays audio. Returns a way to stop. */
let quietUsers = 0;
function stayAwake(from) {
  if (kind === 'computer') return () => {};
  quietUsers++;
  if (navigator.audioSession) navigator.audioSession.type = 'playback';
  $('quiet').play().catch((err) => console.warn('This stops when the phone is locked:', err.message));
  lockScreen('Receiving files', from);
  return () => {
    if (--quietUsers) return;
    $('quiet').pause();
    if (navigator.audioSession) navigator.audioSession.type = 'auto';
  };
}
// Audio may only start after a tap. Files that are accepted without one need it unlocked beforehand.
function unlockQuiet() {
  if (quietUsers || ![...devices.keys()].some(trusts)) return;
  removeEventListener('click', unlockQuiet);
  $('quiet').play().then(() => { if (!quietUsers) $('quiet').pause(); }).catch(() => {});
}
if (kind !== 'computer') addEventListener('click', unlockQuiet);

/** Keeps received files on a phone until they are saved, as iOS may shut down the page while it is locked. */
const shelf = (mode, work) => new Promise((resolve, reject) => {
  const open = indexedDB.open('received', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('files');
  open.onerror = () => reject(open.error);
  open.onsuccess = () => {
    const step = open.result.transaction('files', mode);
    const request = work(step.objectStore('files'));
    step.oncomplete = () => { open.result.close(); resolve(request.result); };
    step.onabort = step.onerror = () => { open.result.close(); reject(step.error); };
  };
});
const unshelve = (t) => shelf('readwrite', (s) => s.delete(t)).catch(() => {});
async function restoreShelf() {
  if (kind === 'computer') return;
  for (const { t, files, from, at, later } of await shelf('readonly', (s) => s.getAll()).catch(() => [])) {
    if (Date.now() - at > 24 * 3600_000) unshelve(t); else keep(files, from, t, later);
  }
}

const canShare = (files) => kind !== 'computer' && !!navigator.canShare?.({ files });
/** Phones: opens the share sheet, which has "Save to Files" and "Save Image". Computers, and phones where that fails: downloads. */
async function save(files) {
  if (canShare(files)) {
    say('Choose Save to Files, or Save Image for Photos', 8000);
    try { await navigator.share({ files }); return true; } catch (err) {
      if (['AbortError', 'InvalidStateError'].includes(err.name)) { // closed without choosing, or already open
        say('Not saved yet. It is still under Transfers.', 8000);
        return false;
      }
      say('Downloading to Files instead…', 8000);
    }
  }
  for (const file of files) {
    const href = URL.createObjectURL(file);
    el('a', { href, download: file.name }).click();
    setTimeout(() => URL.revokeObjectURL(href), 60_000);
    if (files.length > 1) await new Promise((r) => setTimeout(r, 250)); // browsers drop downloads that start together
  }
  return true;
}
function keep(files, from, t, later = false) {
  const line = el('li');
  const label = el('div', { textContent: files.length === 1 ? files[0].name : `${files[0].name} and ${files.length - 1} more` });
  const state = el('small', { textContent: `From ${from}` });
  label.append(state);
  const button = el('button', { className: 'pill', textContent: 'Save' });
  const run = async () => { if (!await save(files)) return; state.textContent = `From ${from} · Saved`; if (kind !== 'computer') unshelve(t); };
  button.onclick = run;
  line.append(label, button);
  $('received').prepend(line);
  $('received-section').hidden = $('open-inbox').hidden = false;
  if (kind === 'computer') { // already accepted, and downloads need no further tap
    run();
    say(`${count(files.length)} from ${from} saved to Downloads`, 8000);
    return;
  }
  if (later) return; // the person said "Not now"; it waits under Transfers
  const picture = files.find((f) => f.type.startsWith('image/'));
  let art = files.length === 1 ? extension(files[0].name) : String(files.length);
  if (picture) {
    art = el('img', { src: URL.createObjectURL(picture), alt: picture.name, draggable: false });
    art.onerror = () => art.replaceWith(extension(picture.name));
  }
  dropCard({
    art, title: files.length === 1 ? files[0].name : count(files.length),
    detail: `From ${from} · ${sizeText(files.reduce((n, f) => n + f.size, 0))} · Not in Files or Photos until you save it`,
    yes: 'Save', no: 'Not now', onYes: run, onNo() { shelf('readwrite', (s) => s.put({ t, files, from, at: Date.now(), later: true }, t)).catch(() => {}); say('Not saved yet. It is still under Transfers.', 8000); },
  });
}

// --- Alerts ---
const bytes = (base64) => Uint8Array.from(atob(base64.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const canAlert = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const worker = 'serviceWorker' in navigator ? navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).catch(() => null) : null;
const config = api('config').catch(() => ({}));
navigator.serviceWorker?.addEventListener('message', check);

/**
 * A mark that browsers on one computer share, so that it is not listed on itself. Only a hash leaves the page.
 * Two phones of one model would look the same, so phones have none.
 */
const machine = (async () => {
  if (kind !== 'computer') return null;
  let graphics = '';
  try {
    const gl = document.createElement('canvas').getContext('webgl');
    graphics = gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info')?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  } catch { /* no graphics: the rest has to do */ }
  const text = [type, navigator.hardwareConcurrency, navigator.maxTouchPoints, graphics].join('|');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(digest.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
})().catch(() => null);

/** This device's notification address, if the person allowed alerts. */
async function subscription() {
  if (!canAlert || Notification.permission !== 'granted') return null;
  try {
    const { pushManager } = await worker;
    const key = bytes((await config).vapidKey);
    let sub = await pushManager.getSubscription();
    if (sub && String(new Uint8Array(sub.options.applicationServerKey ?? [])) !== String(key)) { await sub.unsubscribe(); sub = null; }
    return (sub ?? await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })).toJSON();
  } catch (err) {
    console.warn('No alerts:', err);
    return null;
  }
}
async function register() {
  const { devices: list, alerts } = await api('join', { name: me.name, kind, system: type, machine: await machine, sub: await subscription() });
  alertsOn = alerts;
  $('alerts-home').hidden = canAlert || !onApple;
  $('alerts-text').textContent = alerts ? 'On. This device is alerted even when WiFi Drop is closed.'
    : !canAlert ? (onApple ? 'To get alerts, even when locked:' : 'This browser does not support alerts. Keep the page open to receive files.')
    : Notification.permission === 'denied' ? 'Blocked. Allow notifications for WiFi Drop in your settings, then reopen it.'
    : 'Off. Files can only arrive while this page is open.';
  $('alerts').hidden = alerts || !canAlert || Notification.permission === 'denied';
  return list;
}
$('alerts').onclick = async () => {
  await Notification.requestPermission();
  await register().catch(() => {});
  updateStatus();
};
$('nudge').textContent = kind === 'computer' ? 'Turn on alerts' : 'Make it work when locked';
$('nudge').onclick = () => (onApple && !installed ? $('open-install') : canAlert && Notification.permission === 'default' ? $('alerts') : $('open-setup')).click();

// --- Staying in the list ---
/** What this device still needs so that it can be reached while the page is closed. */
const setupStep = () => (onApple && !installed ? 'home'
  : kind !== 'computer' ? (canAlert && Notification.permission === 'default' ? 'alerts' : null)
  : type === 'Mac' ? 'mac' : null);
const INSTALL = {
  home: { title: 'Not ready for a locked screen yet', text: `Right now, files only reach this ${type} while this page is open. Do this once to be notified when it is locked:` },
  alerts: { title: 'One last tap', text: `Get a notification when a file is sent to this ${type}, even when it is locked. Nothing else to set up.`, button: 'Turn on alerts' },
  mac: { title: 'Keep this Mac in the list', text: 'Files can then reach you with no page open. Each one asks you to Accept or Decline.', button: 'Copy the setup command' },
};
function prepareInstall() {
  const step = setupStep();
  if (!step) return;
  const { title, text, button } = INSTALL[step];
  $('install-title').textContent = title;
  $('install-text').textContent = text;
  $('install-home').hidden = step !== 'home';
  $('install-mac').hidden = true;
  $('install-go').hidden = !button;
  $('install-go').textContent = button ?? '';
  $('install-command').textContent = `curl -fsSL ${location.origin}/mac.sh | bash`;
  $('install-go').onclick = async () => {
    if (step === 'alerts') { $('install').close(); $('alerts').click(); return; }
    $('install-mac').hidden = false;
    try { await navigator.clipboard.writeText($('install-command').textContent); $('install-go').textContent = 'Copied. Now paste it in Terminal'; } catch { $('install-go').textContent = 'Copy the command below'; }
  };
}
/** Asks once for each step, when the page opens. */
function offerInstall() {
  const step = setupStep();
  // A phone that scanned a code is meant to be reachable, so it is reminded until that works.
  const remind = kind !== 'computer' && localStorage.paired;
  if (!step || (localStorage['asked-' + step] && !remind) || pile.length || document.querySelector('dialog[open]')) return;
  localStorage['asked-' + step] = '1';
  $('open-install').click();
}
function prepareAdd() {
  const qr = qrcode(0, 'M');
  qr.addData(`${location.origin}/#pair=${me.room}${me.id}`);
  qr.make();
  $('add-qr').innerHTML = qr.createSvgTag({ scalable: true, margin: 3 });
  $('add-address').textContent = location.host;
}
$('mac-setup').hidden = type !== 'Mac';

// --- Sheets: swipe down to close ---
const prepare = { install: prepareInstall, add: prepareAdd };
for (const name of ['inbox', 'setup', 'install', 'add']) {
  const sheet = $(name);
  $('open-' + name).onclick = () => { prepare[name]?.(); $('setup').close(); sheet.style.transform = ''; sheet.showModal(); };
  const close = (from = 0) => {
    const motion = animate(sheet, [{ transform: `translateY(${from}px)` }, { transform: 'translateY(100%)' }], { duration: 260, easing: 'cubic-bezier(.4, 0, .8, .6)' });
    if (motion) motion.onfinish = () => sheet.close(); else sheet.close();
  };
  sheet.querySelector('.close').onclick = () => close();
  sheet.onclick = (e) => { if (e.target === sheet) close(); };
  track(sheet.querySelector('.grip'), {
    move: (dx, dy) => { sheet.style.transform = `translateY(${Math.max(dy, 0)}px)`; },
    end(dx, dy, vx, vy) {
      if (vy > 500 || dy > sheet.clientHeight * .4) return close(dy);
      animate(sheet, [{ transform: sheet.style.transform || 'none' }, { transform: 'none' }], { duration: 300 });
      sheet.style.transform = '';
    },
  });
}

// --- Joining a group of devices ---
const inviteLink = () => `${location.origin}/#join=${me.room}`;
$('manual').ontoggle = () => { if ($('manual').open) showInvite(); };
async function showInvite() {
  const qr = qrcode(0, 'M');
  qr.addData(inviteLink());
  qr.make();
  $('qr').innerHTML = qr.createSvgTag({ scalable: true, margin: 3 });
  $('code').textContent = '…';
  try { $('code').textContent = (await api('code')).code; } catch { $('code').textContent = '(no connection)'; }
}
$('copy-link').onclick = async () => {
  try { await navigator.clipboard.writeText(inviteLink()); $('copy-link').textContent = 'Copied'; } catch { prompt('Copy this link', inviteLink()); }
  setTimeout(() => { $('copy-link').textContent = 'Copy link'; }, 1500);
};
function welcome(room) {
  $('welcome').hidden = false;
  $('join-name').value = me.name || guess;
  $('join-cancel').onclick = () => { history.replaceState(null, '', '/'); $('welcome').hidden = true; start(); };
  $('welcome-join').onsubmit = async (e) => {
    e.preventDefault();
    const asked = canAlert ? Notification.requestPermission().catch(() => {}) : null; // must come first: browsers only allow it right after a tap
    $('join').disabled = true;
    $('join-error').textContent = '';
    await asked;
    const before = { room: me.room, name: me.name };
    saveMe({ room, name: $('join-name').value.trim() || guess });
    try { await enter(); $('welcome').hidden = true; } catch (err) {
      saveMe(before);
      $('join-error').textContent = sentence(err.message);
    }
    $('join').disabled = false;
  };
}
$('use-code').onsubmit = async (e) => {
  e.preventDefault();
  $('code-error').textContent = '';
  try {
    const { room } = await api('redeem', { code: $('join-code').value });
    $('setup').close();
    welcome(room);
  } catch (err) { $('code-error').textContent = err.message; }
};
/** Starts over as a new device that remembers nobody. */
async function leaveGroup() {
  await api('leave').catch(() => {}); // or the old identity would stay in everyone's list for a while
  saveMe({ room: newToken(), id: newToken(), secret: newToken(), trusted: [], ask: [] });
  location.replace('/');
}
$('leave').onclick = async () => {
  if (!confirm('Forget all remembered devices?')) return;
  leaveGroup();
};
$('name').onchange = () => { saveMe({ name: $('name').value.trim() || guess }); $('name').value = me.name; register().catch(() => {}); };
$('name').onkeydown = (e) => { if (e.key === 'Enter') $('name').blur(); };

let started = false;
/** Registers this device, then keeps the list and the mailbox up to date. */
async function enter() {
  let list = await register();
  const code = localStorage.pairing;
  if (code) {
    try {
      await api('pair', { code: code.slice(0, 32), target: code.slice(32) });
      localStorage.removeItem('pairing');
      list = (await api('hello')).devices;
    } catch (err) {
      if (err.status === 404) { localStorage.removeItem('pairing'); say(err.message, 10_000); }
    }
  }
  history.replaceState(null, '', '/');
  $('name').value = me.name;
  offline = false;
  showDevices(list);
  updateStatus();
  if (started) return;
  started = true;
  offerInstall();
  restoreShelf();
  // A computer stays available while its tab is open, even behind other windows. Alerts wake it without polling.
  const kept = Object.values(openOffers());
  localStorage.offers = '{}';
  for (const offer of kept) if (Date.now() - offer.at < 10 * 60_000) onOffer(offer);
  startPolling({ mayRunHidden: () => kind === 'computer' || !$('quiet').paused, offer: onOffer, cancel: onCancel, listenHidden: () => kind === 'computer' && !alertsOn });
  let searching = Date.now();
  let last = Date.now();
  addEventListener('pointerdown', () => { searching = Date.now(); });
  setInterval(() => { // quick while someone is using the page, easy on the server otherwise
    const pause = document.hidden ? 55_000 : Date.now() - searching < 2 * 60_000 ? 4000 : 25_000;
    if ((document.hidden && kind !== 'computer') || Date.now() - last < pause) return;
    last = Date.now();
    refresh();
  }, 1000);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { if (kind !== 'computer') sayAway(); return; }
    document.title = 'WiFi Drop';
    searching = Date.now();
    refresh();
    check();
  });
  addEventListener('pagehide', sayAway);
  addEventListener('pageshow', (e) => { if (e.persisted) refresh(); });
}
function start() {
  if (!me.room) saveMe({ room: newToken(), name: guess });
  if (me.name === type) saveMe({ name: guess });
  enter().catch((err) => {
    if (err.status === 410) return leaveGroup();
    offline = true;
    updateStatus();
    setTimeout(start, 3000);
  });
}

// Two tabs would take each other's messages, so only the newest one stays active.
const tabs = new BroadcastChannel('tabs');
tabs.postMessage('new');
tabs.onmessage = () => {
  stopPolling();
  document.body.replaceChildren(el('p', { className: 'moved', textContent: 'WiFi Drop is open in another tab.' }));
};

layout();
fillDeck([]);
/** Scanning a device's code joins its group and takes its files without asking, as only its owner's screen shows it. */
const scanned = /^#pair=([0-9a-f]{32})([0-9a-f]{32})$/.exec(location.hash);
if (scanned) {
  const [, room, id] = scanned;
  const code = room + id;
  if (id !== me.id && localStorage.paired !== code) { // a Home Screen app opens with the same code every time
    localStorage.paired = code;
    localStorage.pairing = code; // done once this device is registered
    setTrust(id, true);
  }
}
const invited = /^#join=([0-9a-f]{32})$/.exec(location.hash)?.[1];
addEventListener('hashchange', () => { if (location.hash) location.reload(); });
if (invited && invited !== me.room) welcome(invited); else start();
