/**
 * Service worker minimo: apenas habilita a instalacao do PWA.
 * Network-only para tudo -- API (/api/*), PDV, caixa, Kanban, portal e
 * qualquer dado dinamico NUNCA entram em cache. Unica excecao: a pagina
 * estatica /offline, precacheada p/ avisar quando o PC esta sem internet.
 */
const CACHE = 'erp-offline-v1';
const OFFLINE_URL = '/offline';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.add(OFFLINE_URL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return; // rede, sem interferencia

  if (request.mode === 'navigate') {
    // Navegacao: rede primeiro; sem internet, cai p/ /offline.
    event.respondWith(fetch(request).catch(() => caches.match(OFFLINE_URL)));
    return;
  }

  // API, PDV, caixa, Kanban, portal e todo o resto: direto p/ a rede,
  // zero cache de dados dinamicos.
  event.respondWith(fetch(request));
});
