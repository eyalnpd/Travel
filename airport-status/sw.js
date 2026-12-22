const C='apt-v1.05.3',A=['./','./index.html','./manifest.webmanifest','./icon-192.png'];
const RELAY='https://travel-relay.eyal-6ba.workers.dev';
self.addEventListener('install',e=>{self.skipWaiting();e.waitUntil(caches.open(C).then(c=>c.addAll(A)))});
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
self.addEventListener('fetch',e=>{const u=new URL(e.request.url);
if(u.origin!==location.origin)return;
e.respondWith(fetch(e.request,{cache:'no-store'}).catch(()=>caches.match(e.request)))});
// A push arrives with no content. Ask the relay what to show, then show it.
self.addEventListener('push',e=>{e.waitUntil((async()=>{let msgs=[];
  try{const sub=await self.registration.pushManager.getSubscription();if(sub){const b=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(sub.endpoint));
    const h=[...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,'0')).join('');const r=await fetch(RELAY+'/push/next?e='+h,{cache:'no-store'});if(r.ok)msgs=(await r.json()).messages||[]}}catch(err){}
  if(!msgs.length)msgs=[{title:'Travel Status',body:'There is an update on your trip. Open the app to see it.'}];
  for(const m of msgs)await self.registration.showNotification(String(m.title||'Travel Status').slice(0,80),{body:String(m.body||'').slice(0,200),icon:'icon-192.png',badge:'icon-192.png'})})())});
self.addEventListener('notificationclick',e=>{e.notification.close();e.waitUntil((async()=>{const all=await self.clients.matchAll({type:'window',includeUncontrolled:true});for(const c of all){if('focus' in c)return c.focus()}if(self.clients.openWindow)return self.clients.openWindow('./')})())});
