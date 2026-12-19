# WiFi Drop

Send photos and files straight between your devices: https://wifi-drop-ten.vercel.app

Add each device once with a QR code, link or short code. To send, pick files and flick them at a device. It gets an alert, even when locked, and chooses Accept or Decline.

## Good to know

- Files go directly between the two browsers (WebRTC) and are never stored on the server. Vercel and Redis only hold the device list, notification addresses and short-lived messages that connect the two devices.
- Both devices should be on the same Wi-Fi. There is no relay, so a VPN or a strict network can block transfers.
- The sender keeps the page open until the transfer finishes. On a phone, save received files before closing the app.
- On iPhone, alerts only work when WiFi Drop is opened from the Home Screen.
- Anyone with your QR code, link or a current code can join your group and offer you files. Remove devices in Setup.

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
| `lib/api.js` | Groups, devices and mailboxes |
| `api/` | Vercel functions |

## Deploy

Pushing to `main` deploys to Vercel. The project needs an Upstash Redis database (`KV_REST_API_URL`, `KV_REST_API_TOKEN`) and notification keys (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`). Changing the keys turns alerts off until each device opens the app again.

The earlier version, which ran on a computer on the local network, is in the history at commit `645151e`.
