// Shows "… wants to send you …" even when the page is closed or the phone is locked.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

const pages = () => self.clients.matchAll({ type: 'window', includeUncontrolled: true });

self.addEventListener('push', (e) => {
  const { title, t } = e.data.json();
  e.waitUntil((async () => {
    await self.registration.showNotification(title, { body: 'Tap to accept or decline', tag: t, icon: '/icon-192.png', badge: '/icon-192.png' });
    for (const page of await pages()) page.postMessage('check');
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const [page] = await pages();
    if (!page) return self.clients.openWindow('/');
    page.postMessage('check');
    return page.focus();
  })());
});
