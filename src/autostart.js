import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
const node = process.execPath;
const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
// systemd expands % and $ even inside quotes
const unit = (s) => `"${s.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;

function write(file, content, encoding) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, encoding);
}

const platforms = {
  win32: {
    file: () => path.join(process.env.APPDATA, 'Microsoft/Windows/Start Menu/Programs/Startup/WiFi Drop.vbs'),
    on(file) {
      // The BOM marks the script as UTF-16 so non-English paths work.
      write(file, `\ufeffCreateObject("WScript.Shell").Run """${node}"" ""${cli}"" start", 0, False\r\n`, 'utf16le');
      execFileSync('wscript.exe', [file]);
    },
    off() {},
  },
  darwin: {
    file: () => path.join(os.homedir(), 'Library/LaunchAgents/local.wifi-drop.plist'),
    on(file) {
      write(file, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.wifi-drop</string>
  <key>ProgramArguments</key>
  <array><string>${xml(node)}</string><string>${xml(cli)}</string><string>start</string></array>
  <key>RunAtLoad</key><true/>
</dict></plist>
`);
      try { execFileSync('launchctl', ['unload', file], { stdio: 'ignore' }); } catch { /* was not loaded */ }
      execFileSync('launchctl', ['load', file]);
    },
    off: (file) => execFileSync('launchctl', ['unload', file]),
  },
  linux: {
    file: () => path.join(os.homedir(), '.config/systemd/user/wifi-drop.service'),
    on(file) {
      write(file, `[Unit]
Description=WiFi Drop

[Service]
ExecStart=${unit(node)} ${unit(cli)} start
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`);
      execFileSync('systemctl', ['--user', 'daemon-reload']);
      execFileSync('systemctl', ['--user', 'enable', '--now', 'wifi-drop']);
    },
    off: () => execFileSync('systemctl', ['--user', 'disable', '--now', 'wifi-drop']),
  },
};

export function autostart(mode = 'on') {
  const platform = platforms[process.platform];
  if (!platform) throw new Error(`Auto-start is not supported on ${process.platform}.`);
  if (!['on', 'off'].includes(mode)) throw new Error('Use "npm run autostart" or "npm run autostart off".');
  const file = platform.file();
  if (mode === 'on') {
    platform.on(file);
    console.log('WiFi Drop is running and will start whenever you sign in.');
  } else if (fs.existsSync(file)) {
    platform.off(file);
    fs.rmSync(file);
    console.log('WiFi Drop will no longer start when you sign in.');
  } else {
    console.log('Auto-start was not on.');
  }
}
