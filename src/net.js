import os from 'node:os';
import net from 'node:net';

const toInt = (ip) => ip.split('.').reduce((n, part) => ((n << 8) | Number(part)) >>> 0, 0);
const toIp = (n) => [24, 16, 8, 0].map((shift) => (n >>> shift) & 255).join('.');

/** Usable IPv4 interfaces: skips loopback and self-assigned (169.254.x.x) addresses. */
export function lanInterfaces(interfaces = os.networkInterfaces()) {
  return Object.values(interfaces).flat()
    .filter((i) => i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.'))
    .map((i) => ({
      address: i.address,
      netmask: i.netmask,
      broadcast: toIp((toInt(i.address) | ~toInt(i.netmask)) >>> 0),
    }));
}

/** The local address on the same subnet as `remote`, or undefined. */
export function addressFacing(remote, list = lanInterfaces()) {
  return list.find(({ address, netmask }) => {
    const mask = toInt(netmask);
    return ((toInt(address) & mask) >>> 0) === ((toInt(remote) & mask) >>> 0);
  })?.address;
}

export const stripV6 = (ip = '') => ip.replace(/^::ffff:/, '');

/**
 * True for hostnames that only exist on a local network. Used to stop websites
 * on the internet from using a visitor's browser to reach WiFi Drop.
 */
export function isLocalHostname(hostname) {
  if (net.isIPv4(hostname)) {
    return /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(hostname);
  }
  return hostname.endsWith('.local') || /^[a-z0-9_-]+$/i.test(hostname);
}
