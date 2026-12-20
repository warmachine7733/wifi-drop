import test from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../lib/api.js';
import { memoryRedis } from '../scripts/memory-redis.js';

const token = (n) => String(n).padStart(32, '0');
const ROOM = token('a');
const SUB = { endpoint: 'https://web.push.apple.com/abc', keys: { p256dh: 'p'.repeat(40), auth: 'a'.repeat(22) } };

function setup() {
  const pushed = [];
  const state = { result: 'sent', now: 1e12 };
  const call = createApi({ redis: memoryRedis(), push: async (sub, payload) => { pushed.push(payload); return state.result; }, vapidKey: 'key', now: () => state.now });
  const device = (n, room = ROOM, ip = '1.2.3.4') => {
    const me = { room, id: token(n), secret: token(`${n}${n}${n}`) };
    return (op, data = {}) => call({ op, ...me, ...data }, ip);
  };
  return { call, device, pushed, state };
}
const fails = (promise, status) => assert.rejects(promise, (err) => err.status === status);
const offer = { type: 'offer', t: token(9), count: 2, size: 10, names: ['a.jpg', 'b.jpg'] };

test('devices in a group see each other, awake or asleep', async () => {
  const { device, state } = setup();
  const [pc, phone] = [device(1), device(2)];
  await pc('join', { name: 'PC' });
  const { devices } = await phone('join', { name: 'iPhone', kind: 'phone', sub: SUB });
  assert.deepEqual(devices, [{ id: token(1), name: 'PC', kind: 'computer', awake: true, alerts: false, near: false }]);
  await phone('away');
  assert.deepEqual((await pc('hello')).devices, [{ id: token(2), name: 'iPhone', kind: 'phone', awake: false, alerts: true, near: false }]);
  state.now += 31 * 24 * 3600 * 1000;
  assert.deepEqual((await pc('hello')).devices, [], 'forgotten after a month');
});

test('an offer alerts the other device and waits in its mailbox once', async () => {
  const { device, pushed, state } = setup();
  const [pc, phone] = [device(1), device(2)];
  await pc('join', { name: 'PC' });
  await phone('join', { name: 'iPhone', sub: SUB });
  assert.deepEqual(await pc('send', { to: token(2), message: { ...offer, name: 'Someone else', extra: 1 } }), { alerted: true });
  assert.equal(pushed[0].title, 'PC wants to send you 2 files');
  const { messages } = await phone('poll');
  assert.deepEqual(messages, [{ ...offer, from: token(1), name: 'PC', at: state.now }]);
  assert.deepEqual((await phone('poll')).messages, []);

  state.result = 'gone';
  assert.deepEqual(await pc('send', { to: token(2), message: { ...offer, t: token(8) } }), { alerted: false });
  assert.equal((await pc('hello')).devices[0].alerts, false);
});

test('outsiders and impostors get nothing', async () => {
  const { device, call } = setup();
  const [pc, phone, outsider] = [device(1), device(2), device(3, token('b'), '9.9.9.9')];
  await pc('join', { name: 'PC' });
  await phone('join', { name: 'iPhone' });
  await outsider('join', { name: 'Outsider' });
  await fails(outsider('send', { to: token(2), message: offer }), 404);
  await fails(outsider('hello', { room: ROOM }), 410);
  for (const op of ['join', 'hello', 'away', 'send', 'code', 'forget']) {
    await fails(pc(op, { secret: token(5), to: token(2), message: offer, target: token(2) }), 410);
  }
  await pc('send', { to: token(2), message: offer });
  for (const type of ['deny', 'cancel']) await fails(outsider('send', { to: token(1), message: { type, t: offer.t } }), 404);
  await fails(pc('send', { to: token(2), message: { type: 'deny', t: offer.t } }), 404);
  await phone('send', { to: token(1), message: { type: 'deny', t: offer.t } });
  await fails(call({ op: 'constructor' }), 400);
  await fails(call({ op: 'hello', room: 'x' }), 400);
  await fails(pc('send', { to: token(2), message: { type: 'offer', t: 'x' } }), 400);
});

test('only real push services are accepted as notification addresses', async () => {
  const { device } = setup();
  for (const endpoint of ['https://evil.com/x', 'http://web.push.apple.com/x', 'https://push.apple.com.evil.com/x', 'https://web.push.apple.com:8080/x', 'http://169.254.169.254/']) {
    assert.equal((await device(1)('join', { name: 'PC', sub: { ...SUB, endpoint } })).alerts, false, endpoint);
  }
  assert.equal((await device(1)('join', { name: 'PC', sub: SUB })).alerts, true);
});

test('codes lead to the group, and guessing is limited', async () => {
  const { device, call } = setup();
  await device(1)('join', { name: 'PC' });
  const { code } = await device(1)('code');
  assert.deepEqual(await call({ op: 'redeem', code: ` ${code.toLowerCase()} ` }, '5.5.5.5'), { room: ROOM });
  for (let i = 0; i < 20; i++) await fails(call({ op: 'redeem', code: 'WRONG1' }, '6.6.6.6'), 404);
  await fails(call({ op: 'redeem', code }, '6.6.6.6'), 429);
});

test('a forgotten device is out', async () => {
  const { device } = setup();
  await device(1)('join', { name: 'PC' });
  await device(2)('join', { name: 'iPhone' });
  await device(1)('forget', { target: token(2) });
  await fails(device(2)('hello'), 410);
  await device(2)('away');
  assert.deepEqual((await device(1)('hello')).devices, []);
});

test('devices on the same Wi-Fi find each other, and accepting makes it last', async () => {
  const { device, state } = setup();
  const [pc, phone, elsewhere] = [device(1, token('c')), device(2, token('d')), device(3, token('e'), '9.9.9.9')];
  await pc('join', { name: 'PC' });
  await phone('join', { name: 'iPhone', kind: 'phone' });
  assert.deepEqual((await elsewhere('join', { name: 'Elsewhere' })).devices, []);
  const seen = async (d) => (await d('hello')).devices.map((x) => [x.name, x.near, x.awake]);
  assert.deepEqual(await seen(pc), [['iPhone', true, true]]);
  await fails(elsewhere('send', { to: token(1), message: offer }), 404);

  await phone('away');
  assert.deepEqual(await seen(pc), [], 'a nearby device is gone once it closes the page');
  await phone('hello');
  await pc('send', { to: token(2), message: offer });
  state.now += 100_000; // the sender's page went to the background meanwhile
  await phone('send', { to: token(1), message: { type: 'accept', t: offer.t, sdp: { type: 'offer', sdp: 'x' } } });
  await phone('away');
  assert.deepEqual(await seen(pc), [['iPhone', false, false]], 'remembered while asleep');
  assert.deepEqual(await seen(phone), [['PC', false, true]]);

  await pc('forget', { target: token(2) });
  await phone('away');
  assert.deepEqual(await seen(pc), []);
  await fails(phone('hello', { room: token('c') }), 410);
});

test('a phone that moved to its Home Screen is listed once', async () => {
  const { device } = setup();
  await device(1)('join', { name: 'PC' });
  await device(2)('join', { name: 'iPhone' });
  await device(2)('away');
  await device(3, token('f'))('join', { name: 'iPhone' });
  assert.deepEqual((await device(1)('hello')).devices.map((d) => d.id), [token(3)]);
});

for (const kind of ['server', 'desktop']) test(`a ${kind} receiver stays listed between its rare check-ins`, async () => {
  const { device, state } = setup();
  const [pc, pi] = [device(1, token('c')), device(2, token('d'))];
  await pi('join', { name: 'Pi', kind, sub: SUB });
  await pc('join', { name: 'PC' });
  const seen = async () => (await pc('hello')).devices.map((d) => [d.name, d.kind, d.awake]);
  state.now += 14 * 60_000;
  assert.deepEqual(await seen(), [['Pi', kind, true]]);
  assert.deepEqual(await pc('send', { to: token(2), message: offer }), { alerted: true });
  state.now += 2 * 60_000;
  assert.deepEqual(await seen(), []);
});

test('a sleeping phone is listed as the copy that can be alerted, even if the other was used later', async () => {
  const { device, state } = setup();
  const pc = device(1);
  await pc('join', { name: 'PC' });
  await device(2)('join', { name: 'iPhone', kind: 'phone', sub: SUB });
  await device(2)('away');
  state.now += 60_000;
  await device(3)('join', { name: 'iPhone', kind: 'phone' });
  await device(3)('away');
  assert.deepEqual((await pc('hello')).devices.map((d) => [d.id, d.awake, d.alerts]), [[token(2), false, true]]);
});

test('a phone that was added to the Home Screen again is listed once, and other names stay', async () => {
  const { device, state } = setup();
  const pc = device(1);
  await pc('join', { name: 'PC' });
  for (const [n, name] of [[2, 'iPhone'], [4, 'Other iPhone'], [3, 'iPhone']]) {
    await device(n)('join', { name, kind: 'phone', sub: SUB });
    await device(n)('away');
    state.now += 60_000;
  }
  assert.deepEqual((await pc('hello')).devices.map((d) => d.id).sort(), [token(3), token(4)]);
});

test('starting over leaves no copy behind, and a closed phone is soon gone', async () => {
  const { device, state } = setup();
  const [pc, phone] = [device(1, token('c')), device(2, token('d'))];
  const seen = async () => (await pc('hello')).devices.map((d) => d.id);
  await pc('join', { name: 'PC' });
  await phone('join', { name: 'iPhone', kind: 'phone' });
  assert.deepEqual(await seen(), [token(2)]);
  await phone('leave');
  await device(3, token('e'))('join', { name: 'iPhone', kind: 'phone' });
  assert.deepEqual(await seen(), [token(3)]);
  await fails(phone('hello'), 410);
  state.now += 50_000;
  assert.deepEqual(await seen(), []);
});

test('scanning a code links two devices, and either can start over without resetting the other', async () => {
  const { device } = setup();
  const [pc, phone] = [device(1, token('c')), device(2, token('d'), '9.9.9.9')];
  await pc('join', { name: 'PC' });
  await phone('join', { name: 'iPhone', kind: 'phone' });
  await fails(phone('pair', { target: token(1), code: token('f') }), 404);
  assert.deepEqual((await pc('hello')).devices, []);
  await phone('pair', { target: token(1), code: token('c') });
  assert.deepEqual((await pc('hello')).devices.map((d) => [d.id, d.near]), [[token(2), false]]);
  assert.deepEqual((await phone('hello')).devices.map((d) => [d.id, d.near]), [[token(1), false]]);
  await phone('leave');
  assert.deepEqual((await pc('hello')).devices, []);
});

test('a computer is not listed on itself, but another one like it is', async () => {
  const { device } = setup();
  const [chrome, edge, old, other, phone] = [1, 2, 3, 4, 5].map((n) => device(n, token(`a${n}`)));
  const join = (d, name, machine, kind = 'computer') => d('join', { name, kind, system: 'Windows PC', machine });
  await join(chrome, 'Windows PC (Chrome)', token('7'));
  await join(edge, 'My PC', token('7'));
  await old('join', { name: 'Windows PC', kind: 'computer' });
  await join(other, 'Windows PC (Chrome)', token('8'));
  await join(phone, 'iPhone', undefined, 'phone');
  const seen = async (d) => (await d('hello')).devices.map((x) => x.id).sort();
  assert.deepEqual(await seen(chrome), [token(4), token(5)]);
  assert.deepEqual(await seen(edge), [token(4), token(5)]);
  assert.deepEqual(await seen(phone), [token(1), token(2), token(3), token(4)]);
});
