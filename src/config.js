import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const home = () => process.env.WIFIDROP_HOME || path.join(os.homedir(), '.wifi-drop');

/** Loads the config, creating it on first run. Edit the file to change the name or folder. */
export function loadConfig() {
  const file = path.join(home(), 'config.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`Cannot read ${file}: ${err.message}`);
  }
  const config = {
    id: crypto.randomUUID(),
    name: os.hostname().replace(/\.local$/, ''),
    port: 8765,
    saveDir: path.join(os.homedir(), 'Downloads', 'WiFi Drop'),
  };
  fs.mkdirSync(home(), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
  return config;
}
