import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { safeName } from '../src/storage.js';
import { lanInterfaces, addressFacing, isLocalHostname } from '../src/net.js';
import { encodeAnnouncement, decodeAnnouncement } from '../src/discovery.js';
import { createServer, deviceMenu, deviceList } from '../src/server.js';
import { createBrowsers } from '../src/browsers.js';
import { createNotifier } from '../src/notify.js';

async function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wifidrop-'));
  const saveDir = path.join(root, 'saved');
  fs.mkdirSync(saveDir);
  const notified = [];
  const config = { name: 'test-pc', port: 0, saveDir };
  const browsers = createBrowsers(path.join(root, 'spool'));
  browsers.restore();
  const server = createServer(config, () => [], browsers, () => {}, (names) => notified.push(...names));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  config.port = server.address().port;
  t.after(() => {
    browsers.stop();
    server.closeAllConnections();
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { saveDir, browsers, notified, port: config.port, base: `http://127.0.0.1:${config.port}` };
}
const form = (...files) => {
  const body = new FormData();
  for (const [name, data] of files) body.append('file', new Blob([data]), name);
  return body;
};
const until = async (check) => {
  for (let i = 0; i < 150 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
};

test('safeName keeps normal names and neutralises hostile ones', () => {
  assert.equal(safeName('IMG_0001.HEIC'), 'IMG_0001.HEIC');
  assert.equal(safeName('../../evil.exe'), 'evil.exe');
  assert.equal(safeName('C:\\Windows\\a.txt'), 'a.txt');
  assert.equal(safeName('a.txt:stream'), 'a.txt_stream');
  assert.equal(safeName('CON.txt'), '_CON.txt');
  assert.equal(safeName('..'), 'file');
  assert.equal(safeName(undefined), 'file');
  const long = safeName('फ'.repeat(500) + '.jpg');
  assert.ok(long.endsWith('.jpg') && Buffer.byteLength(long) <= 200);
});

test('network helpers', () => {
  const list = lanInterfaces({
    wifi: [{ family: 'IPv4', internal: false, address: '192.168.88.3', netmask: '255.255.255.0' }],
    dead: [{ family: 'IPv4', internal: false, address: '169.254.1.2', netmask: '255.255.0.0' }],
  });
  assert.deepEqual(list.map((i) => i.broadcast), ['192.168.88.255']);
  assert.equal(addressFacing('192.168.88.40', list), '192.168.88.3');
  assert.equal(addressFacing('10.0.0.1', list), undefined);
  for (const h of ['192.168.1.2', '172.20.0.1', 'localhost', 'wifidrop.local', 'prt117']) assert.ok(isLocalHostname(h), h);
  for (const h of ['evil.com', '8.8.8.8', '10.evil.com', '']) assert.ok(!isLocalHostname(h), h);
});

test('announcements round-trip and junk is ignored', () => {
  const self = { id: 'computer-1', name: 'pc', port: 8765 };
  const decoded = decodeAnnouncement(encodeAnnouncement(self, [{ id: 'browser-1', name: 'iPhone' }]));
  assert.deepEqual(decoded, { ...self, browsers: [{ id: 'browser-1', name: 'iPhone', address: undefined, online: true, seen: 0 }] });
  const hostile = decodeAnnouncement(encodeAnnouncement(self, [{ id: 'browser-1', name: 'x', address: 'evil.com', online: false, seen: 'now' }]));
  assert.deepEqual(hostile.browsers, [{ id: 'browser-1', name: 'x', address: undefined, online: false, seen: 0 }]);
  for (const junk of ['junk', 'null', '{}', '{"app":"wifi-drop","id":"computer-1","port":"80@evil.com"}']) {
    assert.equal(decodeAnnouncement(Buffer.from(junk)), null);
  }
});

test('menu lists computers and phones, keeps same names apart, and skips the asker', () => {
  const self = { name: 'pc', address: '1.1.1.1', port: 1, browsers: [{ id: 'asker', name: 'me' }] };
  const peer = { name: 'pc', address: '2.2.2.2', port: 1, browsers: [{ id: 'phone', name: 'iPhone' }] };
  assert.deepEqual(deviceMenu(self, [peer], 'asker'), {
    pc: 'http://1.1.1.1:1/api/upload',
    'pc (2)': 'http://2.2.2.2:1/api/upload',
    iPhone: 'http://2.2.2.2:1/api/upload?to=phone',
  });
});

test('a page is not offered the computer it is open on, but the iPhone shortcut sees all', async (t) => {
  const { base } = await setup(t);
  assert.deepEqual(await (await fetch(`${base}/api/devices?me=page-1234`)).json(), {});
  assert.deepEqual(Object.keys(await (await fetch(`${base}/api/devices`)).json()), ['test-pc']);
  const self = { name: 'pi', address: '1.1.1.1', port: 1, browsers: [] };
  const peer = { name: 'pc', address: '2.2.2.2', port: 1, browsers: [{ id: 'phone', name: 'iPhone' }] };
  assert.deepEqual(Object.keys(deviceMenu(self, [peer], 'page-1234', '2.2.2.2')), ['pi', 'iPhone']);
});

test('lists devices, then uploads to the listed URL without overwriting', async (t) => {
  const { base, saveDir } = await setup(t);
  const menu = await (await fetch(`${base}/api/devices`)).json();
  for (const data of ['one', 'two']) {
    assert.equal((await fetch(menu['test-pc'], { method: 'POST', body: form(['फोटो é.jpg', data]) })).status, 200);
  }
  assert.equal(fs.readFileSync(path.join(saveDir, 'फोटो é.jpg'), 'utf8'), 'one');
  assert.equal(fs.readFileSync(path.join(saveDir, 'फोटो é (2).jpg'), 'utf8'), 'two');
});

test('only files saved on this computer trigger its notification', async (t) => {
  const { base, browsers, notified } = await setup(t);
  browsers.connect('phone-123', 'iPhone', { write() {}, end() {}, on() {} });
  await fetch(`${base}/api/upload?to=phone-123`, { method: 'POST', body: form(['phone.txt', 'x']) });
  await fetch(`${base}/api/upload`, { method: 'POST', body: form(['pc.txt', 'x']) });
  assert.deepEqual(notified, ['pc.txt']);
});

test('files arriving together share one notification', async () => {
  const shown = [];
  const notify = createNotifier('folder', (...args) => shown.push(args), 30);
  for (const name of ['a', 'b', 'c', 'd']) notify([name]);
  await until(() => shown.length);
  assert.deepEqual(shown, [['4 files received', 'a, b, c and 1 more', 'folder']]);
});

test('the page can be installed', async (t) => {
  const { base } = await setup(t);
  const { icons } = await (await fetch(`${base}/manifest.webmanifest`)).json();
  for (const url of ['/icon-180.png', ...icons.map((i) => i.src)]) {
    const res = await fetch(base + url);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type').split(';')[0], 'image/png');
  }
});

test('several same-named files in one request are all kept', async (t) => {
  const { base, saveDir } = await setup(t);
  await fetch(`${base}/api/upload`, { method: 'POST', body: form(['a.txt', '1'], ['a.txt', '2'], ['a.txt', '3']) });
  const contents = fs.readdirSync(saveDir).map((f) => fs.readFileSync(path.join(saveDir, f), 'utf8'));
  assert.deepEqual(contents.sort(), ['1', '2', '3']);
});

test('internet websites cannot use a local browser to get in', async (t) => {
  const { base, port, saveDir } = await setup(t);
  const post = (origin) => fetch(`${base}/api/upload`, { method: 'POST', headers: { origin }, body: form(['a.txt', 'x']) });
  assert.equal((await post('https://evil.com')).status, 403);
  assert.equal((await post('null')).status, 403);
  assert.deepEqual(fs.readdirSync(saveDir), []);
  assert.equal((await post('http://192.168.1.5:8765')).status, 200);
  const preflight = (origin) => fetch(`${base}/api/upload`, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST' } });
  const allowed = await preflight('http://192.168.1.5:8765');
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://192.168.1.5:8765');
  assert.equal((await preflight('https://evil.com')).status, 403);
  const rebound = await new Promise((resolve) => {
    http.get({ port, host: '127.0.0.1', path: '/api/devices', headers: { host: 'evil.com' } }, (res) => { res.resume(); resolve(res.statusCode); });
  });
  assert.equal(rebound, 403);
});

test('files reach a phone page, including after it reconnects', async (t) => {
  const { base, browsers } = await setup(t);
  // The server skips pages on its own machine, so connect a stand-in directly.
  const connect = () => {
    const page = { text: '', write(s) { this.text += s; }, end() {}, on() {} };
    browsers.connect('phone-123', 'iPhone', page);
    return page;
  };
  const first = connect();
  const menu = await (await fetch(`${base}/api/devices`)).json();
  const res = await fetch(menu.iPhone, { method: 'POST', body: form(["it's (1).jpg", 'photo']) });
  assert.equal(await res.text(), "it's (1).jpg → iPhone");
  const { token, name, size } = JSON.parse(first.text.match(/data: (.*)/)[1]);
  assert.deepEqual([name, size], ["it's (1).jpg", 5]);
  const download = await fetch(`${base}/api/files/${token}`);
  assert.equal(await download.text(), 'photo');
  assert.match(download.headers.get('content-disposition'), /^attachment; filename\*=UTF-8''it%27s%20%281%29\.jpg$/);
  assert.ok(connect().text.includes(token));

  // The sender can follow it: waiting, then received, then saved.
  assert.equal(res.headers.get('x-file-tokens'), token);
  const state = async () => (await (await fetch(`${base}/api/status?tokens=${token},unknown`)).json());
  assert.deepEqual(await state(), { [token]: 'waiting' }, 'showing a preview is not saving');
  assert.equal((await fetch(`${base}/api/files/${token}/received`, { method: 'POST' })).status, 204);
  assert.deepEqual(await state(), { [token]: 'received' });
  await (await fetch(`${base}/api/files/${token}?save`)).text();
  await fetch(`${base}/api/files/${token}/received`, { method: 'POST' });
  assert.deepEqual(await state(), { [token]: 'saved' });
  assert.equal((await fetch(`${base}/api/files/unknown/received`, { method: 'POST' })).status, 404);

  const gone = await fetch(`${base}/api/upload?to=not-here`, { method: 'POST', body: form(['a', 'x']) });
  assert.equal(gone.status, 404);
});

const fakePage = () => {
  const page = { text: '', write(s) { this.text += s; }, end() {}, on(event, fn) { if (event === 'close') this.close = fn; } };
  return page;
};

test('a sleeping phone stays listed, and its files survive a restart', async (t) => {
  const { base, browsers } = await setup(t);
  const phone = { address: '192.168.1.9', phone: true };
  const page = fakePage();
  browsers.connect('phone-123', 'iPhone', page, phone);
  const laptop = fakePage();
  browsers.connect('laptop-12', 'Mac browser', laptop, { address: '192.168.1.8' });
  page.close();
  laptop.close();

  const [, target] = await (await fetch(`${base}/api/targets`)).json();
  assert.deepEqual([target.name, target.asleep], ['iPhone', true]);
  assert.equal(browsers.has('laptop-12'), false, 'only phones are remembered');
  const sent = await fetch(target.url, { method: 'POST', body: form(['a.txt', 'hello']) });
  assert.equal(sent.status, 200);
  fs.writeFileSync(path.join(browsers.spoolDir, 'leftover.part'), 'x');

  const restarted = createBrowsers(browsers.spoolDir);
  t.after(() => restarted.stop());
  restarted.restore();
  assert.deepEqual(fs.readdirSync(browsers.spoolDir), ['a.txt']);
  // Opening it from the Home Screen gives the same phone a new id.
  const again = fakePage();
  restarted.connect('phone-456', 'iPhone', again, phone);
  assert.ok(again.text.includes(sent.headers.get('x-file-tokens')));
  assert.deepEqual(restarted.list().map((p) => [p.id, p.online]), [['phone-456', true]]);
});

test('a phone known to two computers is listed once, where it was last', () => {
  const on = (id, online, seen) => [{ id, name: 'iPhone', address: '3.3.3.3', online, seen }];
  const list = (a, b) => deviceList({ name: 'pi', address: '1.1.1.1', port: 1, browsers: a }, [{ name: 'pc', address: '2.2.2.2', port: 1, browsers: b }])
    .filter((d) => d.name.startsWith('iPhone')).map((d) => [d.url.split('=')[1], d.asleep]);
  assert.deepEqual(list(on('at-pi', false, 5), on('at-pc', false, 9)), [['at-pc', true]]);
  assert.deepEqual(list(on('at-pi', true, 5), on('at-pc', false, 9)), [['at-pi', false]]);
});

test('an interrupted upload leaves nothing behind', async (t) => {
  const { port, saveDir } = await setup(t);
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  socket.write(`POST /api/upload HTTP/1.1\r\nHost: localhost\r\nContent-Type: multipart/form-data; boundary=B\r\nContent-Length: 999999\r\n\r\n--B\r\nContent-Disposition: form-data; name="file"; filename="big.mov"\r\n\r\n${'x'.repeat(50000)}`);
  await until(() => fs.readdirSync(saveDir).length === 1);
  assert.equal(fs.readdirSync(saveDir).length, 1, 'upload started');
  socket.destroy();
  await until(() => fs.readdirSync(saveDir).length === 0);
  assert.deepEqual(fs.readdirSync(saveDir), []);
});
