/* 才藝課小手帳 Service Worker
   目的:離線時也打得開 App(資料本來就在 localStorage,只差外殼載不進來)
   注意:瀏覽器規定 Service Worker 只在 https 或 localhost 生效。
        GitHub Pages 是 https,會正常註冊;用 http 開啟時這支不會被註冊,App 仍可使用,只是沒有離線外殼。
        同步走 GitHub API(跨來源),下面的 fetch 處理一開頭就放行,絕不快取。
   改版時把 CACHE 的版號 +1,舊快取會自動清掉。 */
const CACHE_PREFIX = 'yui-shell-';
const CACHE = CACHE_PREFIX + 'v27';
const CORE_SHELL = ['./', './index.html', './sync-core.js', './gh-store.js', './lock.js', './manifest.json'];
const OPTIONAL_SHELL = ['./icon-192.png', './icon-512.png'];

// HTTP キャッシュを経由せず取得して保存する(古い index.html と新しい JS の混在を防ぐ)
function fetchFresh(c, u){
  const req = new Request(u, {cache:'reload'});
  return fetch(req).then(res=>{
    if(!res || !res.ok) throw new Error('shell fetch failed: ' + u);
    return c.put(u, res);
  });
}

self.addEventListener('install', e=>{
  e.waitUntil(
    caches.open(CACHE)
      .then(c=> Promise.all(CORE_SHELL.map(u=> fetchFresh(c, u))).then(()=>Promise.all(OPTIONAL_SHELL.map(u=> fetchFresh(c, u).catch(()=>{})))))
      .then(()=> self.skipWaiting())
  );
});

self.addEventListener('activate', e=>{
  e.waitUntil(
    caches.keys()
      .then(ks=> Promise.all(ks.filter(k=> (k==='lesson-shell-v4' || k.startsWith(CACHE_PREFIX)) && k!==CACHE).map(k=> caches.delete(k))))
      .then(()=> self.clients.claim())
  );
});

self.addEventListener('fetch', e=>{
  const req = e.request;
  if(req.method !== 'GET') return;
  let url;
  try{ url = new URL(req.url); }catch(err){ return; }
  if(url.origin !== location.origin) return;              // Google Fonts 等外部資源交給瀏覽器自己處理

  // 網路優先,成功就順手更新快取;失敗才拿快取(離線時外殼還開得起來)
  e.respondWith(
    fetch(req).then(res=>{
      if(res && res.ok && res.type === 'basic'){
        const copy = res.clone();
        caches.open(CACHE).then(c=> c.put(req, copy)).catch(()=>{});
      }
      return res;
    }).catch(()=>
      caches.match(req, {ignoreSearch:true}).then(r=> r || (req.mode==='navigate' ? caches.match('./index.html') : Response.error()))
    )
  );
});
