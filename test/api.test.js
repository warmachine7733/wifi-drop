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
  const device = (n, room = ROOM) => {
    const me = { room, id: token(n), secret: token(`${n}${n}${n}`) };
    return (op, data = {}) => call({ op, ...me, ...data }, '1.2.3.4');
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
  assert.deepEqual(devices, [{ id: token(1), name: 'PC', kind: 'computer', awake: true, alerts: false }]);
  await phone('away');
  assert.deepEqual((await pc('hello')).devices, [{ id: token(2), name: 'iPhone', kind: 'phone', awake: false, alerts: true }]);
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
  assert.deepEqual(await pc('send', { to: token(2), message: offer }), { alerted: false });
  assert.equal((await pc('hello')).devices[0].alerts, false);
});

test('outsiders and impostors get nothing', async () => {
  const { device, call } = setup();
  const [pc, phone, outsider] = [device(1), device(2), device(3, token('b'))];
  await pc('join', { name: 'PC' });
  await phone('join', { name: 'iPhone' });
  await outsider('join', { name: 'Outsider' });
  await fails(outsider('send', { to: token(2), message: offer }), 404);
  await fails(outsider('hello', { room: ROOM }), 410);
  for (const op of ['join', 'hello', 'away', 'send', 'code', 'forget']) {
    await fails(pc(op, { secret: token(5), to: token(2), message: offer, target: token(2) }), 410);
  }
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
  assert.deepEqual((await device(1)('hello')).devices, []);
});
