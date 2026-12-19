import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import busboy from 'busboy';
import { saveStream, safeName } from './storage.js';
import { cleanName, isId } from './discovery.js';
import { stripV6, isLocalHostname } from './net.js';

const asset = (file, type) => ({ type, body: fs.readFileSync(new URL(`../public/${file}`, import.meta.url)) });
const assets = new Map([
  ['/', asset('index.html', 'text/html')],
  ['/manifest.webmanifest', asset('manifest.webmanifest', 'application/manifest+json')],
  ...['/icon-180.png', '/icon-192.png', '/icon-512.png'].map((url) => [url, asset(url.slice(1), 'image/png')]),
]);

/**
 * Maps device name to upload URL: the shape the iOS "Choose from List" action
 * displays. `exceptId` leaves out the device that is asking.
 */
export function deviceMenu(self, peers, exceptId) {
  const computers = [self, ...[...peers].sort((a, b) => a.name.localeCompare(b.name))];
  const entries = computers.map((c) => [c.name, `http://${c.address}:${c.port}/api/upload`]);
  for (const c of computers) {
    for (const b of c.browsers) {
      if (b.id !== exceptId) entries.push([b.name, `http://${c.address}:${c.port}/api/upload?to=${b.id}`]);
    }
  }
  const menu = new Map();
  for (const [name, url] of entries) {
    let label = name;
    for (let n = 2; menu.has(label); n++) label = `${name} (${n})`;
    menu.set(label, url);
  }
  return Object.fromEntries(menu);
}

async function receive(req, dir) {
  const saves = [];
  const form = busboy({ headers: req.headers, defParamCharset: 'utf8' });
  form.on('file', (_field, stream, { filename }) => {
    const save = saveStream(stream, dir, filename).then((file) => ({ file, name: safeName(filename) }));
    save.catch(() => {}); // reported by Promise.all below
    saves.push(save);
  });
  try {
    await pipeline(req, form);
  } catch (err) {
    await Promise.allSettled(saves);
    throw err;
  }
  return Promise.all(saves);
}

function hostnameOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

export function createServer(config, getPeers, browsers, log = console.log, notify = () => {}) {
  async function handle(req, res) {
    const origin = req.headers.origin;
    // No PIN is needed on this Wi-Fi, but websites on the internet must not get in
    // through someone's browser. Local pages and the iOS shortcut pass these checks.
    const fromLocal = isLocalHostname(hostnameOf(`http://${req.headers.host}`))
      && (origin === undefined || isLocalHostname(hostnameOf(origin)));

    const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
    if (fromLocal && origin) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Access-Control-Expose-Headers'] = 'X-File-Tokens';
    }
    const reply = (status, body, type = 'text/plain') => {
      if (!req.complete) headers.Connection = 'close';
      res.writeHead(status, { ...headers, 'Content-Type': `${type}; charset=utf-8` });
      res.end(body);
    };
    if (!fromLocal) return reply(403, 'FAILED: only devices on this network can use WiFi Drop');

    // Browsers ask permission before a page from one computer uploads to another.
    if (req.method === 'OPTIONS') {
      headers['Access-Control-Allow-Methods'] = 'GET, POST';
      return reply(204, '');
    }

    const url = new URL(req.url, 'http://localhost');
    const query = url.searchParams;
    const remote = stripV6(req.socket.remoteAddress);
    const local = stripV6(req.socket.localAddress);

    const found = req.method === 'GET' && assets.get(url.pathname);
    if (found) return reply(200, found.body, found.type);

    if (req.method === 'GET' && url.pathname === '/api/devices') {
      const self = { name: config.name, port: config.port, address: local, browsers: browsers.list() };
      return reply(200, JSON.stringify(deviceMenu(self, getPeers(), query.get('me'))), 'application/json');
    }

    if (req.method === 'GET' && url.pathname === '/api/receive') {
      const id = query.get('id');
      if (!isId(id)) return reply(400, 'FAILED: bad device id');
      // Computers running WiFi Drop already receive files; don't list them twice.
      if (remote === local || getPeers().some((p) => p.address === remote)) return reply(204, '');
      res.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream' });
      res.write('retry: 2000\n\n');
      return browsers.connect(id, cleanName(query.get('name')), res);
    }

    // Lets the sender follow files that are waiting for a phone.
    if (req.method === 'GET' && url.pathname === '/api/status') {
      const tokens = (query.get('tokens') ?? '').split(',');
      const states = tokens.flatMap((token) => (browsers.file(token) ? [[token, browsers.file(token).state]] : []));
      return reply(200, JSON.stringify(Object.fromEntries(states)), 'application/json');
    }

    const receipt = /^\/api\/files\/([\w-]+)\/received$/.exec(url.pathname);
    if (req.method === 'POST' && receipt) {
      return browsers.advance(receipt[1], 'received') ? reply(204, '') : reply(404, 'Not found');
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/files/')) {
      const token = url.pathname.slice('/api/files/'.length);
      const entry = browsers.file(token);
      if (!entry) return reply(404, 'This file has expired. Ask for it to be sent again.');
      res.writeHead(200, {
        ...headers,
        'Content-Type': 'application/octet-stream',
        'Content-Length': entry.size,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(entry.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
      });
      try {
        await pipeline(fs.createReadStream(entry.file), res);
      } catch {
        return; // receiver cancelled
      }
      // Pages also load photos just to show them; only a real download counts as saved.
      if (query.has('save')) browsers.advance(token, 'saved');
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/upload') {
      const to = query.get('to');
      if (to && !browsers.has(to)) return reply(404, 'FAILED: that device is no longer connected');
      const target = to ? browsers.list().find((b) => b.id === to).name : config.name;
      const saved = await receive(req, to ? browsers.spoolDir : config.saveDir);
      if (!saved.length) return reply(400, 'FAILED: no file was received');
      if (to) headers['X-File-Tokens'] = saved.map(({ file, name }) => browsers.deliver(to, file, name)).join(',');
      const names = saved.map(({ file, name }) => (to ? name : path.basename(file))).join(', ');
      if (!to) notify(saved.map(({ file }) => path.basename(file)));
      log(`${names} from ${remote} to ${target}`);
      return reply(200, `${names} → ${target}`);
    }

    return reply(404, 'Not found');
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      log(`Transfer failed: ${err.message}`);
      if (res.headersSent || res.destroyed) return res.destroy();
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
      res.end(`FAILED: ${err.message}`);
    });
  });
  server.requestTimeout = 0; // Node's default cuts off uploads after 5 minutes
  return server;
}
