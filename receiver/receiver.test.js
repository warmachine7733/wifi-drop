import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'receiver-'));
process.env.WIFI_DROP_FOLDER = dir;
process.env.WIFI_DROP_STATE = path.join(dir, 'state.json');
const { safeName, place, isLocal, directOnly } = await import('./index.js');
test.after(() => fs.rmSync(dir, { recursive: true }));

test('names cannot leave the folder or hide', () => {
  assert.equal(safeName('../../etc/passwd'), 'passwd');
  assert.equal(safeName('C:\\x\\a.jpg'), 'a.jpg');
  assert.equal(safeName('.bashrc'), 'bashrc');
  for (const bad of ['', '..', '/', null]) assert.ok(safeName(bad).length && !safeName(bad).startsWith('.'));
  assert.ok(Buffer.byteLength(safeName('é'.repeat(500) + '.jpg')) <= 200);
});

test('existing files are never replaced', () => {
  const add = (text) => { const temp = path.join(dir, 'temp'); fs.writeFileSync(temp, text); return place(temp, 'a.txt'); };
  assert.deepEqual([add('1'), add('2'), add('3')], ['a.txt', 'a (2).txt', 'a (3).txt']);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), '1');
});

test('only addresses on the same network are local', () => {
  const own = Object.values(os.networkInterfaces()).flat().find((i) => !i.internal && i.family === 'IPv4');
  if (own) assert.ok(isLocal(own.address) && isLocal(`::ffff:${own.address}`));
  for (const far of ['8.8.8.8', '2001:4860:4860::8888', '127.0.0.1', '', 'x.local']) assert.equal(isLocal(far), false, far);
});

test('internet addresses of the sender are not used', () => {
  const host = 'a=candidate:1 1 udp 2113937151 x.local 5000 typ host generation 0';
  const sdp = ['v=0', host, 'a=candidate:2 1 udp 1677729535 203.0.113.5 5000 typ srflx raddr 0.0.0.0 rport 0', 'a=mid:0', ''].join('\r\n');
  assert.equal(directOnly(sdp), ['v=0', host, 'a=mid:0', ''].join('\r\n'));
});
