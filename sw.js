// 오프라인에서도 열리도록 앱 파일을 저장해 둠.
// 앱을 고친 뒤에는 VERSION 을 올려야 새 버전이 받아짐.
const VERSION = 'todo-v32';
const FILES = ['./', './index.html', './manifest.webmanifest', './icons/icon-192.png', './icons/icon-512.png', './icons/icon-180.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION)
    .then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
// 인터넷이 되면 항상 서버에서 최신 파일을 확인하고, 안 되면 저장해 둔 파일
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url), sameOrigin = url.origin === location.origin;
  // 우리집 달력(홈어시스턴트) · 깃 백업과 주고받는 내용은 건드리지도 저장하지도 않음
  if (!sameOrigin && !['image', 'font', 'style'].includes(e.request.destination)) return;
  if (sameOrigin && url.pathname.endsWith('/sw.js')) return;   // 새 버전 확인은 항상 서버에 직접
  if (sameOrigin && url.pathname.startsWith('/api/')) return;   // 맥 서버와 주고받는 할 일은 저장하지 않음
  // 같은 사이트 파일은 브라우저 캐시(최대 10분)를 건너뛰고 서버에 확인. 서버가 오류를 내거나 4초 넘게 답이 없으면 저장해 둔 파일
  const saved = () => caches.match(e.request, { ignoreSearch: true }).then(r => r || (e.request.mode === 'navigate' ? caches.match('./index.html') : undefined));
  const net = fetch(sameOrigin ? new Request(e.request, { cache: 'no-cache' }) : e.request)
    .then(res => { if (res.ok || res.type === 'opaque') { const copy = res.clone(); caches.open(VERSION).then(c => c.put(e.request, copy)); } return res; });
  const slow = new Promise(r => setTimeout(r, 4000));
  e.respondWith(
    Promise.race([net.catch(() => null), sameOrigin ? slow : net.catch(() => null)])
      .then(res => (res && (res.ok || res.type === 'opaque') ? res : saved().then(c => c || net)))
  );
});
