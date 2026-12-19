// Local copy for development: node scripts/dev.js [port]. Keeps everything in memory.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as webpush from 'web-push';
import { GET as manifest } from '../api/manifest.js';
import { createApi } from '../lib/api.js';
import { memoryRedis } from './memory-redis.js';

const root = fileURLToPath(new URL('../public/', import.meta.url));
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.wav': 'audio/wav', '.webmanifest': 'application/manifest+json' };
const { headers: rules } = JSON.parse(fs.readFileSync(new URL('../vercel.json', import.meta.url)));
const security = Object.fromEntries(rules[0].headers.map(({ key, value }) => [key, value]));
const call = createApi({
  redis: memoryRedis(), vapidKey: webpush.generateVAPIDKeys().publicKey,
  push: async (sub, payload) => { console.log('push:', payload.title); return 'sent'; },
});
const port = Number(process.argv[2] ?? 3000);

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);
  const reply = (status, type, body) => { res.writeHead(status, { ...security, 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
  if (url.pathname === '/api/op') {
    let text = '';
    for await (const part of req) text += part;
    try {
      return reply(200, 'application/json', JSON.stringify(await call(JSON.parse(text), 'local')));
    } catch (err) {
      return reply(err.status ?? 500, 'application/json', JSON.stringify({ error: err.message }));
    }
  }
  if (url.pathname === '/api/manifest') return reply(200, 'application/manifest+json', await manifest({ url: url.href }).text());
  const file = path.join(root, path.normalize(url.pathname === '/' ? 'index.html' : url.pathname));
  if (!file.startsWith(root) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return reply(404, 'text/plain', 'Not found');
  return reply(200, types[path.extname(file)] ?? 'application/octet-stream', fs.readFileSync(file));
}).listen(port, 'localhost', () => console.log(`http://localhost:${port}`));
