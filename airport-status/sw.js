const C='apt-v3.04.7',A=['./','./index.html','./manifest.webmanifest','./icon-192.png'];
const RELAY='https://travel-relay.eyal-6ba.workers.dev';
self.addEventListener('install',e=>{self.skipWaiting();e.waitUntil(caches.open(C).then(c=>Promise.all(A.map(async a=>{const r=await fetch(a+'?n='+Date.now(),{cache:'no-store'});if(!r.ok)throw new Error(a);await c.put(a,r)}))))});
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
// Network first, but never hang: on a weak connection (6 s for the page itself, 12 s for the rest) fall back to the saved copy.
// Every good answer refreshes the saved copy, so there is always something to show.
self.addEventListener('fetch',e=>{const u=new URL(e.request.url);
if(u.origin!==location.origin||e.request.method!=='GET')return;
e.respondWith((async()=>{const nav=e.request.mode==='navigate',ctl=new AbortController(),t=setTimeout(()=>ctl.abort(),nav?6000:12000);
  // The page itself is asked for under a new address each time: for up to 10 minutes after a release the host answers the plain one with the previous page.
  try{const q=new URL(u);q.searchParams.set('n',Date.now());q.hash='';const r=await fetch(nav?q.href:e.request,{cache:'no-store',signal:ctl.signal});clearTimeout(t);
    if(r.ok&&!u.search){try{const c=await caches.open(C);await c.put(e.request,r.clone())}catch(err){}}
    return r}
  catch(err){clearTimeout(t);const m=await caches.match(e.request,{ignoreSearch:true})||(nav?(await caches.match('./index.html'))||(await caches.match('./')):null);if(m)return m;throw err}})())});
// A push carries its own text. It is shown at once, even with no connection, and then the relay is told that it arrived.
// An empty push (sent when the text could not be included) asks the relay what to show.
const hOf=async()=>{const sub=await self.registration.pushManager.getSubscription();if(!sub)return '';const b=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(sub.endpoint));return [...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,'0')).join('')};
self.addEventListener('push',e=>{e.waitUntil((async()=>{let msgs=[],own=null;
  try{own=e.data?e.data.json():null}catch(err){}
  if(own&&own.title){await self.registration.showNotification(String(own.title).slice(0,80),{body:String(own.body||'').slice(0,200),icon:'icon-192.png',badge:'icon-192.png'});
    try{const h=await hOf();if(h&&own.id)await fetch(RELAY+'/push/next?e='+h+'&ack='+encodeURIComponent(own.id),{cache:'no-store'})}catch(err){}return}
  try{const sub=await self.registration.pushManager.getSubscription();if(sub){const b=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(sub.endpoint));
    const h=[...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,'0')).join('');const r=await fetch(RELAY+'/push/next?e='+h,{cache:'no-store'});if(r.ok)msgs=(await r.json()).messages||[]}}catch(err){}
  if(!msgs.length)msgs=[{title:'NOT LOADED - open the app',body:'This phone could not get the text of a notice.'}];
  for(const m of msgs)await self.registration.showNotification(String(m.title||'Travel Status').slice(0,80),{body:String(m.body||'').slice(0,200),icon:'icon-192.png',badge:'icon-192.png'})})())});
self.addEventListener('notificationclick',e=>{e.notification.close();e.waitUntil((async()=>{const all=await self.clients.matchAll({type:'window',includeUncontrolled:true});for(const c of all){if('focus' in c)return c.focus()}if(self.clients.openWindow)return self.clients.openWindow('./')})())});
