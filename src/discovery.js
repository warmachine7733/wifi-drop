import dgram from 'node:dgram';
import net from 'node:net';
import makeMdns from 'multicast-dns';
import { lanInterfaces, addressFacing } from './net.js';

export const DISCOVERY_PORT = 8766;
export const SHARED_HOST = 'wifidrop.local';
const ANNOUNCE_MS = 2000;
const OFFLINE_AFTER_MS = 7000;
const MAX_BROWSERS = 20; // keeps the announcement inside one network packet

export const cleanName = (name) =>
  String(name ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 40) || 'Unnamed device';
export const isId = (id) => typeof id === 'string' && /^[\w-]{8,64}$/.test(id);

export function encodeAnnouncement({ id, name, port }, browsers = []) {
  return Buffer.from(JSON.stringify({ app: 'wifi-drop', id, name, port, browsers: browsers.slice(0, MAX_BROWSERS) }));
}

/** Parses an announcement from the network. Returns null if it isn't a valid one. */
export function decodeAnnouncement(buffer) {
  try {
    const m = JSON.parse(buffer.toString());
    if (m.app !== 'wifi-drop' || !isId(m.id) || !Number.isInteger(m.port) || m.port < 1 || m.port > 65535) return null;
    const browsers = (Array.isArray(m.browsers) ? m.browsers : [])
      .filter((b) => isId(b?.id)).slice(0, MAX_BROWSERS)
      .map((b) => ({
        id: b.id,
        name: cleanName(b.name),
        address: net.isIPv4(b.address) ? b.address : undefined,
        online: b.online !== false,
        seen: Number.isFinite(b.seen) ? b.seen : 0,
      }));
    return { id: m.id, name: cleanName(m.name), port: m.port, browsers };
  } catch {
    return null;
  }
}

/** Broadcasts our presence and tracks which other computers are on. */
export function startDiscovery(config, getBrowsers, log = console.error) {
  const peers = new Map();
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

  socket.on('message', (buffer, { address }) => {
    const message = decodeAnnouncement(buffer);
    if (!message || message.id === config.id) return;
    peers.set(message.id, { ...message, address, seen: Date.now() });
  });
  socket.on('error', (err) => log(`Discovery error: ${err.message}`));

  const announce = () => {
    for (const [id, peer] of peers) if (Date.now() - peer.seen > OFFLINE_AFTER_MS) peers.delete(id);
    const packet = encodeAnnouncement(config, getBrowsers());
    // Interfaces are re-read every time so switching Wi-Fi just works.
    for (const { broadcast } of lanInterfaces()) {
      socket.send(packet, DISCOVERY_PORT, broadcast, () => {}); // a dead interface is not fatal
    }
  };
  let timer;
  socket.bind(DISCOVERY_PORT, () => {
    socket.setBroadcast(true);
    announce();
    timer = setInterval(announce, ANNOUNCE_MS);
  });

  return {
    peers: () => [...peers.values()].filter((p) => Date.now() - p.seen <= OFFLINE_AFTER_MS),
    stop: () => { clearInterval(timer); socket.close(); },
  };
}

/**
 * Every running computer answers for the same name, wifidrop.local, so phones
 * need only one address and it works while any computer is on.
 */
export function startSharedName(log = console.error) {
  const responders = new Map();

  const refresh = () => {
    const current = new Set(lanInterfaces().map((i) => i.address));
    for (const [address, mdns] of responders) {
      if (!current.has(address)) { mdns.destroy(); responders.delete(address); }
    }
    for (const address of current) {
      if (responders.has(address)) continue;
      const mdns = makeMdns({ interface: address });
      responders.set(address, mdns);
      mdns.on('error', (err) => log(`Name service error on ${address}: ${err.message}`));
      mdns.on('warning', () => {}); // malformed packets from other devices
      mdns.on('query', ({ questions }, rinfo) => {
        const question = questions.find((q) => q.name.toLowerCase() === SHARED_HOST);
        // Each socket may hear every interface; answer only from the one facing the asker.
        if (!question || addressFacing(rinfo.address) !== address) return;
        const a = { name: SHARED_HOST, type: 'A', ttl: 10, data: address };
        // Says "IPv4 only", so phones don't wait for an IPv6 answer.
        const nsec = { name: SHARED_HOST, type: 'NSEC', ttl: 10, data: { nextDomain: SHARED_HOST, rrtypes: ['A'] } };
        const wantsA = question.type === 'A' || question.type === 'ANY';
        mdns.respond(wantsA ? { answers: [a], additionals: [nsec] } : { answers: [nsec], additionals: [a] });
      });
    }
  };
  refresh();
  const timer = setInterval(refresh, 5000);
  return { stop: () => { clearInterval(timer); for (const m of responders.values()) m.destroy(); } };
}
