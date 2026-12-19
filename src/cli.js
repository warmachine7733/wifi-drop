import os from 'node:os';
import path from 'node:path';
import qrcode from 'qrcode-terminal';
import { loadConfig } from './config.js';
import { createServer } from './server.js';
import { createBrowsers, emptySpool } from './browsers.js';
import { startDiscovery, startSharedName, SHARED_HOST } from './discovery.js';
import { autostart } from './autostart.js';
import { lanInterfaces } from './net.js';
import { createNotifier } from './notify.js';

function qr() {
  const { port } = loadConfig();
  const interfaces = lanInterfaces();
  if (!interfaces.length) console.log('No network found yet. Connect to Wi-Fi, then run: npm run qr');
  for (const { address } of interfaces) {
    console.log(`\nOn a phone, scan this or open http://${SHARED_HOST}:${port} or http://${address}:${port}\n`);
    qrcode.generate(`http://${address}:${port}`, { small: true });
  }
}

function start() {
  const config = loadConfig();
  const browsers = createBrowsers(path.join(os.tmpdir(), 'wifi-drop-waiting'));
  let discovery;
  const server = createServer(config, () => discovery.peers(), browsers, console.log, createNotifier(config.saveDir));
  server.on('error', (err) => {
    console.error(err.code === 'EADDRINUSE'
      ? `Port ${config.port} is in use. WiFi Drop is probably already running.`
      : err.message);
    process.exit(1);
  });
  discovery = startDiscovery(config, browsers.list);
  server.listen(config.port, '0.0.0.0', () => {
    emptySpool(browsers.spoolDir); // only now are we sure no other copy is using it
    startSharedName();
    console.log(`WiFi Drop is on as "${config.name}". Files are saved to ${config.saveDir}`);
    qr();
  });
}

const commands = { start, qr, autostart };
const [command = 'start', argument] = process.argv.slice(2);
try {
  if (!Object.hasOwn(commands, command)) throw new Error(`Unknown command "${command}". Use start, qr or autostart.`);
  commands[command](argument);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
