import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const QUIET_MS = 1500;

// File names come from other devices, so they are passed as data (environment
// variables or arguments) and never become part of a script.
const WINDOWS_TOAST = `
$ErrorActionPreference = 'Stop'
$key = 'HKCU:\\Software\\Classes\\AppUserModelId\\WiFiDrop'
if (-not (Test-Path $key)) { New-Item $key -Force | Out-Null }
Set-ItemProperty $key DisplayName 'WiFi Drop'
$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
$null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml('<toast activationType="protocol"><visual><binding template="ToastGeneric"><text/><text/></binding></visual></toast>')
$xml.DocumentElement.SetAttribute('launch', $env:WIFIDROP_FOLDER)
$text = $xml.GetElementsByTagName('text')
$text.Item(0).InnerText = $env:WIFIDROP_TITLE
$text.Item(1).InnerText = $env:WIFIDROP_BODY
$toast = New-Object Windows.UI.Notifications.ToastNotification $xml
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('WiFiDrop').Show($toast)
`;

const platforms = {
  win32: (title, body, folder) => ['powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_TOAST, 'utf16le').toString('base64')],
    { WIFIDROP_TITLE: title, WIFIDROP_BODY: body, WIFIDROP_FOLDER: pathToFileURL(folder).href }],
  darwin: (title, body) => ['osascript',
    ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, body]],
  linux: (title, body) => ['notify-send',
    ['--app-name=WiFi Drop', '--', title, body.replace(/&/g, '&amp;').replace(/</g, '&lt;')]],
};

/** Shows a desktop notification. On Windows, clicking it opens the folder. */
export function showNotification(title, body, folder) {
  const build = platforms[process.platform];
  if (!build) return;
  const [command, args, env] = build(title, body, folder);
  execFile(command, args, { windowsHide: true, env: { ...process.env, ...env } }, (err) => {
    // A computer without a desktop, such as a server, has nowhere to show it.
    if (err && process.platform !== 'linux') console.error(`Could not show a notification: ${err.message.split('\n')[0]}`);
  });
}

/** Files sent together arrive one by one; this reports them in one notification. */
export function createNotifier(folder, show = showNotification, quietMs = QUIET_MS) {
  let names = [];
  let timer;
  return (received) => {
    names.push(...received);
    clearTimeout(timer);
    timer = setTimeout(() => {
      const title = names.length === 1 ? 'File received' : `${names.length} files received`;
      const more = names.length > 3 ? ` and ${names.length - 3} more` : '';
      show(title, names.slice(0, 3).join(', ') + more, folder);
      names = [];
    }, quietMs);
  };
}
