# WiFi Drop

Send photos and files between any devices on the same Wi-Fi: Windows, macOS, Linux, iPhone, iPad and Android. Nothing goes through the cloud.

## Set up each computer

Install [Node.js](https://nodejs.org) 20 or later, copy this folder over (without `node_modules`), then run:

```
npm install
npm start
```

If the system asks whether Node may accept network connections, allow it. On Windows, tick both private and public networks.

On Linux with a firewall, open TCP 8765, UDP 8766 and UDP 5353.

To keep it running in the background and start it whenever you sign in, stop `npm start` with Ctrl+C and run:

```
npm run autostart
```

`npm run autostart off` stops it starting at sign-in. On Windows, the copy already running stays on until you sign out.

## Connect phones and tablets

Run `npm run qr` on a computer and scan the code, or open `http://wifidrop.local:8765`.

- **iPhone and iPad:** open **Setup** on that page and build the shortcut once. After that, double-tap the back of the iPhone, or use Share in Photos.
- **Android:** use the web page. Add it to the home screen for quick access.
- **To receive on a phone or tablet:** open the page once so it is remembered. It stays listed for a week after you last opened it, shown as asleep while locked or closed. Files wait until you open the page again.

## Use the page

- **Send:** tap the cards to pick files, then flick them at a device. You can also tap a device.
- **Receive:** swipe a card right to save it, or left to leave it in **Transfers** for later.
- **Follow a file:** the device shows progress while sending and a tick once it has the file. **Transfers** lists everything sent as waiting, received or saved. A photo saved by touching and holding it stays "received".

## Install as an app

- **iPhone and iPad:** open the page in Safari, tap Share, then **Add to Home Screen**.
- **Computers running WiFi Drop:** open `http://localhost:8765` in Chrome or Edge and choose **Install app**.
- **Android:** Chrome adds a home screen shortcut. Full installation needs HTTPS.

## Notifications

Computers running WiFi Drop show a notification when files arrive. On Windows, click it to open the folder. Phones and tablets show a banner while the page is open; browsers only allow system notifications over HTTPS.

## Good to know

- At least one computer must be running WiFi Drop. Computers are listed while running it.
- Computers save files to `Downloads/WiFi Drop` and never overwrite an existing file.
- Files sent to a phone wait on a computer for up to a day, in `.wifi-drop/waiting` in your home folder, so it needs enough free disk space.
- There is no PIN. Anyone on the same Wi-Fi can send files to your computers, and transfers are not encrypted. Turn it off on public Wi-Fi.
- If devices can't see each other, check that they are not on a guest network, that the router's "AP isolation" is off, and that no VPN is blocking local traffic.

Change a computer's name, port or save folder in `.wifi-drop/config.json` in your home folder, then restart.

## Develop

`npm test` runs the tests. Code is in `src`, and the web page is `public/index.html`.
"# wifi-drop" 

## Deploy to the Pi

Make changes on the PC, then commit and push them. On the Pi:

```
cd /mnt/Storage/projects/wifi-drop && git pull
```

The Pi's `.git/hooks/post-merge` then updates packages if needed, runs the tests and restarts WiFi Drop. If the tests fail, the running version is left alone. Don't edit files on the Pi, or the pull may be refused.
