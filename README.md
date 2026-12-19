# WiFi Drop

Send photos and files straight between your devices: https://wifi-drop-ten.vercel.app

Open it on two devices on the same Wi-Fi and they find each other. Pick files and flick them at a device, which chooses Accept or Decline. After the first accepted file, devices remember each other and can be alerted even when locked.

## Good to know

- Files go directly between the two browsers (WebRTC) and are never stored on the server. Vercel and Redis only hold the device list, notification addresses and short-lived messages that connect the two devices.
- Files only travel inside the local network, so both devices must be on the same Wi-Fi. Finding each other and Accept or Decline still need internet. A VPN, or Wi-Fi that isolates its devices, can block transfers.
- The sender keeps the page open until the transfer finishes. Locking a phone pauses it; opening WiFi Drop there within 10 minutes carries on. On a phone, save received files before closing the app.
- Scanning the code under **Add an iPhone or Mac** makes the scanning device take files from the one showing it without asking. A phone also stops asking for a device after the first accepted file; **Ask first** in Setup changes that. Every other device still has to ask.
- On iPhone, alerts only work when WiFi Drop is opened from the Home Screen.
- "Same Wi-Fi" means the same internet address. A VPN or iCloud Private Relay hides a device; add it in Setup with a QR code, link or code instead. Some providers share one address between homes, so a stranger could appear nearby. They can only offer files, which you can decline.

## A Mac without a page open

```
curl -fsSL https://wifi-drop-ten.vercel.app/mac.sh | bash
```

The Mac then stays in the list while it is awake, and shows Accept or Decline for each file. Files go to `~/WiFi Drop`. Run it again to update, or add `-s remove` after `bash` to remove it. It needs no password and starts at login. Its log is `~/Library/Logs/WiFi Drop.log`.

## A device without a screen

`receiver/` makes a Raspberry Pi or other always-on Linux computer appear in the list. It saves files in `~/Downloads/WiFi Drop` and accepts by itself, but only from devices on its own network.

```
git clone https://github.com/warmachine7733/wifi-drop ~/wifi-drop
cd ~/wifi-drop/receiver && npm ci
mkdir -p ~/.config/systemd/user && cp wifi-drop.service ~/.config/systemd/user/
systemctl --user enable --now wifi-drop && loginctl enable-linger
```

To update it: `git pull`, `npm ci`, then `systemctl --user restart wifi-drop`.

## Develop

```
npm install
npm run dev    # http://localhost:3000, keeps everything in memory
npm test
```

| Path | What it is |
|---|---|
| `public/app.js` | The page: cards, gestures, joining, alerts |
| `public/net.js` | Messages and the direct connection |
| `public/sw.js` | Shows alerts |
| `public/mac.sh` | Installs the receiver on a Mac |
| `receiver/` | Receives files without a browser |
| `lib/api.js` | Groups, devices and mailboxes |
| `api/` | Vercel functions |

## Deploy

Pushing to `main` deploys to Vercel. The project needs an Upstash Redis database (`KV_REST_API_URL`, `KV_REST_API_TOKEN`) and notification keys (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`). Changing the keys turns alerts off until each device opens the app again.

The earlier version, which ran on a computer on the local network, is in the history at commit `645151e`.
