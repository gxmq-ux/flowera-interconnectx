self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let payload = { title: 'FlowEra', body: 'Incoming continuity event.' };
  try {
    if (event.data) payload = JSON.parse(event.data.text());
  } catch {
    // fallback text
  }
  event.waitUntil(
    self.registration.showNotification(payload.title || 'FlowEra', {
      body: payload.body || '',
      icon: '/favicon.svg',
      badge: '/favicon.svg',
      tag: 'flowera-push',
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) return client.focus();
      }
      return self.clients.openWindow('/platform');
    }),
  );
});
