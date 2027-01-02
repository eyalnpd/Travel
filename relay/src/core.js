// Travel Status relay. Holds the flight data key and the owner code as secrets
// (FLIGHT_KEY, OWNER_CODE) set in the Cloudflare dashboard. Nothing secret lives in this file.
import { countInfo, warnTake } from "./guard.js";
import { track, listAll, reportOf, reportFor } from "./track.js";
import { wifi } from "./wifi.js";
import { obs, taf } from "./obs.js";
import { near, nearInfo, wanted, heard } from "./near.js";
import { fares, runFares, fareInfo, tidy as fareTidy } from "./fares.js";
const safely = async (fn) => { try { return await fn(); } catch (e) { console.log("track", String(e && e.stack || e).slice(0, 300)); } };   // keeping records must never hold up or break the tracking itself
const APP = "https://eyalnpd.github.io/Travel/airport-status/";
const ORIGINS = ["https://eyalnpd.github.io"];
const UP = "https://prod.api.market/api/v1/aedbx/aerodatabox";
const ALL_CAP = 600;  // flight data units the whole app may use per day, everyone and the background checks together
const DAY_CAP = 80; // default flight data units one person may use per day; the owner can change it per person
const capOf = (u) => (Number.isFinite(u.cap) ? u.cap : DAY_CAP);
const OK_PATH = /^\/(flights\/(number|reg|airports\/iata)|airports\/iata)\/[A-Za-z0-9\-\/:.]+$/;

export function cors(req) {
  const o = req.headers.get("Origin") || "";
  const ok = ORIGINS.includes(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);
  return {
    "Access-Control-Allow-Origin": ok ? o : ORIGINS[0],
    Vary: "Origin",
    "Access-Control-Allow-Headers": "content-type,x-user,x-owner,x-follow",
    "Access-Control-Expose-Headers": "x-updated,x-cache,x-age",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Max-Age": "86400",
  };
}
// Every request to a feed has a time limit, so one slow feed can never hold up the others. Flight data that uses units gets
// longer, because giving up on it early could still be charged.
const FEED_MS = 8000, PAID_MS = 15000;
const fetchT = (u, o, ms) => fetch(u, { ...o, signal: AbortSignal.timeout(ms) });
const tfetch = (u, o = {}) => String(u).startsWith(UP) ? upTurn(() => fetchT(u, o, PAID_MS)) : fetchT(u, o, FEED_MS);
// The main flight feed's plan takes one request a second. Everything that asks it goes through here and starts at least 1.1 s apart.
let upLast = 0, upChain = Promise.resolve();
export const upGap = { ms: 1100 };
function upTurn(fn) {
  const go = upChain.then(async () => { const w = upLast + upGap.ms - Date.now(); if (w > 0) await new Promise((z) => setTimeout(z, Math.min(w, upGap.ms))); upLast = Date.now(); });
  upChain = go.catch(() => {}); return go.then(fn);
}
const day = (t) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(t));
async function sha(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function same(a, b) {
  const [x, y] = await Promise.all([sha(a), sha(b)]);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0;
}
function cost(p) {
  return p.startsWith("/airports/") ? 1 : 2;
}
function what(p) {
  const s = p.split("/");
  if (p.startsWith("/flights/number/")) return "checked " + s[3];
  if (p.startsWith("/flights/reg/")) return "followed plane " + s[3];
  if (p.startsWith("/flights/airports/iata/")) return "looked at " + s[4] + " flights";
  return "tested the connection";
}
// one tight line about a looked-up flight, for the owner's People list (the lookup is already paid for)
function brief(path, txt) {
  if (!path.startsWith("/flights/number/")) return null;
  try {
    const list = JSON.parse(txt); if (!Array.isArray(list) || !list.length) return null;
    const stOf = (f) => String(f.status || "").replace(/ /g, "");
    const f = list.find((f) => !f.isCargo && !/^(Arrived|Cancel)/.test(stOf(f))) || list[0];
    const dep = f.departure || {}, arr = f.arrival || {}, st = stOf(f);
    const hh = (t) => { const m = /(\d\d):(\d\d)/.exec((t && t.local) || ""); if (!m) return ""; return m[1] + ":" + m[2]; };
    const ms = (t) => (t && t.utc ? Date.parse(t.utc.replace(" ", "T")) : NaN);
    const o = { r: ((dep.airport || {}).iata || "?") + "\u2192" + ((arr.airport || {}).iata || "?") };
    if (/^Cancel/.test(st)) { o.s = "Cancelled"; o.c = "r"; }
    else if (st === "Diverted") { o.s = "Diverted"; o.c = "r"; }
    else if (st === "Arrived") { o.s = "Landed"; o.c = "g"; o.k = hh(arr.runwayTime || arr.revisedTime || arr.scheduledTime); }
    else if (["Departed", "EnRoute", "Approaching"].includes(st)) { o.s = "In the air"; o.c = "b"; const t = hh(arr.revisedTime || arr.scheduledTime); if (t) o.k = "lands " + t; }
    else {
      const d = Math.round((ms(dep.revisedTime) - ms(dep.scheduledTime)) / 60000);
      if (d >= 15) { o.s = "Delayed " + (d >= 120 ? Math.floor(d / 60) + " h " + (d % 60) + " min" : d + " min"); o.c = "y"; } else { o.s = "On time"; o.c = "g"; }
      const t = hh(dep.revisedTime || dep.scheduledTime); if (t) o.k = "departs " + t;
      if (dep.gate) o.g = String(dep.gate).slice(0, 6);
    }
    return o;
  } catch (e) { return null; }
}
function note(u, a, units, now, x) {
  const d = day(now);
  if (u.day !== d) { u.day = d; u.units = 0; }
  u.units = (u.units || 0) + units;
  u.last = now;
  u.opened = u.opened || now;
  const top = u.acts && u.acts[0];
  if (top && top.a === a && now - top.t < 600000) { top.t = now; if (x) top.x = x; }
  else u.acts = [{ t: now, a, ...(x ? { x } : {}) }, ...(u.acts || [])].slice(0, 5);
}

// short shared memory of lookups: the same flight asked twice costs units once
const MEM = new Map();
function cget(k, ttl) { const e = MEM.get(k); return e && Date.now() - e.t < ttl * 1000 ? e : null; }
function cset(k, v) { if (MEM.size > 300) { const old = [...MEM].sort((a, b) => a[1].t - b[1].t).slice(0, 100); old.forEach(([x]) => MEM.delete(x)); } MEM.set(k, { ...v, t: Date.now() }); }
function ttl(p) { return p.startsWith("/airports/") ? 86400 : p.startsWith("/flights/airports/") ? 600 : 120; }
const FAA = { events: "https://nasstatus.faa.gov/api/airport-events", ops: "https://nasstatus.faa.gov/api/operations-plan" };
async function faaPull(st, which) {
  try {
    const r = await tfetch(FAA[which], { headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" } });
    const t = await r.text();
    await st.put("faadbg:" + which, { at: Date.now(), status: r.status, len: t.length, head: t.slice(0, 40) });
    if (r.ok && /^[\[{]/.test(t.trim()) && t.length < 1500000) { const v = { body: t, at: Date.now() }; MEM.set("faa:" + which, { ...v, t: Date.now() }); await st.put("faa:" + which, v); return true; }
  } catch (e) { try { await st.put("faadbg:" + which, { at: Date.now(), status: 0, err: String(e).slice(0, 120) }); } catch (x) {} }
  return false;
}
// ---- What changed on a flight, and how it did over the past week. Shared by everyone tracking the flight, no names in it.
// The change log costs nothing: it only compares answers the relay has already been given for other reasons.
const LOG_MAX = 24, HIST_UNITS = 6;
async function logFlight(st, now, path, txt) {
  const m = /^\/flights\/number\/([A-Z0-9]{2})(\d{1,4})\/(\d{4}-\d\d-\d\d)$/.exec(path);
  if (!m) return;
  await safely(() => track.main(st, m[1] + m[2], m[3], JSON.parse(txt), now, 2));
  try {
    const list = JSON.parse(txt); if (!Array.isArray(list)) return;
    for (const f of list.slice(0, 4)) {
      const D = f.departure || {}, R = f.arrival || {}, o = (D.airport || {}).iata, d = (R.airport || {}).iata;
      if (f.isCargo || !o || !d) continue;
      const k = "log:" + m[1] + m[2] + "_" + m[3] + ":" + o + d, old = await st.get(k), r = old || { L: [] }, S = String(f.status || "").replace(/ /g, "");
      const gone = ["Departed", "EnRoute", "Approaching", "Arrived", "Diverted"].includes(S), first = !old, was = JSON.stringify(r);
      const add = (w, a, b) => { if (!first) r.L = [...r.L, { t: now, w, a, b }].slice(-LOG_MAX); };
      const dep = utc(D.revisedTime) || utc(D.scheduledTime), txtOf = (v) => String(v || "").replace(/[^A-Za-z0-9 -]/g, "").slice(0, 8);
      if (!gone && dep && !tookOff(D, now) && !(await leftGate(st, m[1], m[2], m[3], o, d, utc(D.scheduledTime), dep))) { if (r.dep && Math.abs(dep - r.dep) >= 60000) add("dep", r.dep, dep); r.dep = dep; }
      for (const [w, v] of [["gate", D.gate], ["gate_d", R.gate], ["belt", R.baggageBelt]]) { const g = txtOf(v); if (g && g !== r[w]) { add(w, r[w] || "", g); r[w] = g; } }
      if (/^Cancel/.test(S) && !r.x) { add("cancel"); r.x = 1; }
      if (S === "Diverted" && !r.dv) { add("divert"); r.dv = 1; }
      if (first || JSON.stringify(r) !== was) { r.at = now; await st.put(k, r); }
    }
  } catch (e) {}
}
const addDays = (d, n) => new Date(Date.parse(d + "T12:00:00Z") + n * 86400000).toISOString().slice(0, 10);
// one week of one flight on one route, from the main source's answer, day by day: la = minutes the touchdown was after the posted arrival
// (gap: how much later the source's other arrival time is, most likely the gate), late = minutes late leaving. Never below 0.
// A day the source has no real time for is null, never "on time". A diverted flight did not land where it should: no landing.
function weekOf(list, o, d, from) {
  const out = [];
  for (let i = 0; i < 7; i++) out.push({ d: addDays(from, i), late: null });
  for (const f of Array.isArray(list) ? list : []) {
    const D = f.departure || {}, R = f.arrival || {}, day0 = String((D.scheduledTime || {}).local || "").slice(0, 10), q = out.find((x) => x.d === day0);
    if (!q || f.isCargo || (D.airport || {}).iata !== o || (R.airport || {}).iata !== d) continue;
    const S = String(f.status || "").replace(/ /g, "");
    if (/^Cancel/.test(S)) { if (q.late == null && q.la == null) q.x = 1; continue; }
    const pa = utc(R.scheduledTime), rw = utc(R.runwayTime), rv = utc(R.revisedTime), t = rw && rw <= Date.now() ? rw : 0;
    if (S === "Arrived" && pa && t) { q.la = Math.max(0, Math.round((t - pa) / 60000)); if (rv) q.gap = Math.round((rv - rw) / 60000); delete q.x; }
    const a = utc(D.scheduledTime), b = utc(D.revisedTime);
    if (!a || !b || !["Departed", "EnRoute", "Approaching", "Arrived", "Diverted"].includes(S)) continue;
    q.late = Math.max(0, Math.round((b - a) / 60000)); delete q.x; delete q.tk; if (tookOff(D, Date.now())) q.tk = 1;   // tk: counted to the takeoff, not to leaving the gate
  }
  return out;
}
const HIST_V = 2;   // 2: with landings
// May the past week be looked up now? Not twice a day, and after a failure only a few times.
const histDue = (h, now) => (h.day !== day(now) || h.v !== HIST_V) && !(h.badDay === day(now) && ((h.bad || 0) >= 2 || (h.busy || 0) >= 6 || now - h.failAt < (h.err === 429 ? 5 : 60) * 60000));
const histRoom = async (st, now) => (await allUsed(st, now)) + HIST_UNITS <= ALL_CAP * 0.8 && (await monthUsed(st, now)) + HIST_UNITS <= MONTH_UNITS * 0.8;
async function histAsk(env, st, fl, o, d, h, now, paid) {
  const hk = "hist:" + fl + ":" + o + d, today = day(now), from = addDays(today, -7), to = addDays(today, -1);
  h = { ...h, bad: h.badDay === today ? (h.bad || 0) + 1 : 1, busy: h.badDay === today ? h.busy || 0 : 0, badDay: today, failAt: now, err: 0 };   // counted before asking, so a failure can never repeat the call
  await st.put(hk, h);
  try {
    const r = await tfetch(UP + "/flights/number/" + fl + "/" + from + "/" + to + "?dateLocalRole=Departure", { headers: { "x-api-market-key": env.FLIGHT_KEY, accept: "application/json" } });
    const txt = await r.text(), good = r.ok || r.status === 204 || r.status === 404;
    await addTotal(st, now, HIST_UNITS, r.ok); await paid(r.ok);
    if (good) { h = { day: today, at: now, v: HIST_V, days: weekOf(r.ok && txt.trim() ? JSON.parse(txt) : [], o, d, from) }; await st.put(hk, h); }
    else { h.err = r.status; if (r.status === 429) { h.bad--; h.busy++; } await st.put(hk, h); }   // "too many requests" is not charged: asked again after 5 minutes, up to 6 times a day
  } catch (e) { if (e && e.name === "TimeoutError") await addTotal(st, now, HIST_UNITS, true); }
  return h;
}
// a week looked up today by an older build has no landings: asked once more, one flight a minute
async function histOld(env, st, now) {
  for (const [k, h] of await st.list({ prefix: "hist:" })) if (h.day === day(now) && histDue(h, now)) { if (await histRoom(st, now)) { const [, fl, r] = k.split(":"); await histAsk(env, st, fl, r.slice(0, 3), r.slice(3), h, now, async () => {}); } return; }
}
const utc = (o) => { const u = o && o.utc; if (!u) return null; const d = Date.parse(u.trim().replace(" ", "T")); return isNaN(d) ? null : d; };
const allUsed = async (st, now) => { const t = await st.get("tot"); return t && t.day === day(now) ? t.dunits || 0 : 0; };
// The paid plan gives 5,000 units a month and most lookups use 2. Stop a little short of it, so the plan never runs dry mid-trip.
const MONTH_UNITS = 4500;
const monthUsed = async (st, now) => { const t = await st.get("tot"); return t && t.month === day(now).slice(0, 7) ? (t.munits == null ? (t.mcalls || 0) * 2 : t.munits) : 0; };   // units; a month begun before units were counted is taken as 2 a call
// The lanes run side by side, so two of them can want to change the same record at once: they take turns here, one record at a time.
const LOCKS = new Map();
function lock(k, fn) {
  const p = (LOCKS.get(k) || Promise.resolve()).catch(() => {}).then(fn);
  LOCKS.set(k, p); const done = () => { if (LOCKS.get(k) === p) LOCKS.delete(k); }; p.then(done, done);
  return p;
}
const addTotal = (st, now, c, ok) => lock("tot", () => addTotal1(st, now, c, ok));
async function addTotal1(st, now, c, ok) {
  const tt = (await st.get("tot")) || { calls: 0, units: 0, day: "", dcalls: 0, dunits: 0, since: now };
  if (tt.day !== day(now)) { tt.day = day(now); tt.dcalls = 0; tt.dunits = 0; }
  if (tt.month !== day(now).slice(0, 7)) { tt.month = day(now).slice(0, 7); tt.mcalls = 0; tt.munits = 0; }
  if (tt.munits == null) tt.munits = (tt.mcalls || 0) * 2;
  tt.calls++; tt.dcalls++;
  if (ok) { tt.units += c; tt.dunits += c; tt.mcalls = (tt.mcalls || 0) + 1; tt.munits += c; }
  await st.put("tot", tt);
}

// ---- notifications (web push with no payload; the phone asks the relay what to show)
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const PUSH_OK = /^https:\/\/([a-z0-9-]+\.)*(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)\//;
const alertsOn = (u, id) => (u.alerts === undefined ? id === "owner" : !!u.alerts);
async function vapid(st) {
  let v = await st.get("vapid");
  if (!v) {
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    v = { pub: b64u(await crypto.subtle.exportKey("raw", kp.publicKey)), jwk: await crypto.subtle.exportKey("jwk", kp.privateKey) };
    await st.put("vapid", v);
  }
  return v;
}
// The text travels inside the notification, encrypted for that one phone (web push standard, RFC 8291): only the phone can read it.
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}
export async function sealPush(p256dh, auth, text) {
  const T = new TextEncoder(), ua = ub64(p256dh), au = ub64(auth), kp = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const mine = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey)), theirs = await crypto.subtle.importKey("raw", ua, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: theirs }, kp.privateKey, 256));
  const ikm = await hkdf(au, shared, cat(T.encode("WebPush: info\0"), ua, mine), 32), salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, T.encode("Content-Encoding: aes128gcm\0"), 16), nonce = await hkdf(salt, ikm, T.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, cat(T.encode(text), new Uint8Array([2]))));
  return cat(salt, new Uint8Array([0, 0, 16, 0, 65]), mine, ct);
}
const PUSH_KEEP = 12 * 3600;   // seconds a notification waits for a phone that is off or in airplane mode
async function sendPush(st, endpoint, msg, keys) {
  const v = await vapid(st);
  const key = await crypto.subtle.importKey("jwk", v.jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const enc = (o) => b64u(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned = enc({ typ: "JWT", alg: "ES256" }) + "." + enc({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 43200, sub: "mailto:eyalnpd@users.noreply.github.com" });
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(unsigned));
  const headers = { TTL: String(PUSH_KEEP), Urgency: "high", Authorization: "vapid t=" + unsigned + "." + b64u(sig) + ", k=" + v.pub }, o = { method: "POST", headers };
  // a phone that has not sent its keys yet (older app version) gets the empty notification and asks for the text, as before
  if (keys && msg) { o.body = await sealPush(keys.p, keys.a, JSON.stringify(msg)); headers["Content-Encoding"] = "aes128gcm"; headers["Content-Type"] = "application/octet-stream"; }
  const r = await tfetch(endpoint, o);
  let why = "";
  if (r.status >= 300) { try { why = (await r.text()).slice(0, 120); } catch (e) {} }
  return { code: r.status, why };
}
// queue a message for every phone of this person and wake the phones. Returns true if the person record changed.
// ---- Owner notes: a small public file in the project. When it carries a new note, the owner (only) gets it as a notification.
// No secret is involved: whoever can save to the project can leave a note, and a note can only ever reach the owner's own phone.
const NOTE_URL = "https://raw.githubusercontent.com/eyalnpd/Travel/main/notes/note.json";
async function runNote(st, now) {
  const r = await tfetch(NOTE_URL, { headers: { "User-Agent": "travel-status-relay", Accept: "application/json" }, cf: { cacheTtl: 0 } });
  if (!r.ok) return "http " + r.status;
  let j; try { j = JSON.parse(await r.text()); } catch (e) { return "bad file"; }
  const id = Number(j && j.id) || 0, seen = await st.get("noteid");
  if (!id) return "no id";
  if (seen === undefined) { await st.put("noteid", id); return "first read"; }       // never replay what was there before this was switched on
  if (id <= seen) return "same";
  await st.put("noteid", id);
  const clean = (s, n) => String(s || "").replace(/[\u0000-\u001f<>]/g, " ").trim().slice(0, n);
  const title = clean(j.title, 60), body = clean(j.body, 170), at = Number(j.at) || 0;
  if (!title || !at || now - at > 45 * 60000 || at - now > 5 * 60000) return "stale";    // an old note is not news
  const u = await st.get("u:owner");
  if (!u || !(u.push || []).length) return "owner has no phone registered";
  await tell(st, "owner", title, body, now);
  return "sent " + id;
}
// What the phone shows. Eyal, 2026-12-30: a notice never says that "something changed", it starts with the type of change.
// The names used inside the server ("UA 1 gate changed") stay as they are; this turns them into the text on the phone.
const partHead = (t, was) => { const m = /^(Departs|Arrives) \S+ \S+ \((?:([+\u2212])(\d+) min|back on schedule)\)/.exec(t); return m ? (m[1] === "Departs" ? "Departure " : "Arrival ") + (!m[2] ? "on time again" : m[2] + " " + m[3] + " min" + (was > +m[3] && m[2] === "+" ? " (was + " + was + ")" : "")) : ""; };
export function shown(title, body) {
  const b = String(body || ""), m = /^([A-Z0-9]{2} \d{1,4})(:? .+)$/.exec(title), g = b.replace(/^Gate /, "").replace(" \u2192 ", " to ").split(" at "), at = g[1] ? " at " + g[1] : "";
  if (m) {
    const nm = m[1], k = m[2];
    if (/^ (delayed|time changed|arrives late|arrival time changed)$/.test(k)) return [partHead(b) || "TIME - " + nm, nm + " \u00b7 " + b];
    if (/^ (arrival )?gate/.test(k)) return [(/arrival/.test(k) ? "ARRIVAL GATE - " : "GATE - ") + g[0], nm + at];
    if (k === " baggage") return ["BAGGAGE - " + g[0].replace(/^Belt/, "belt"), nm + at];
    if (k === ": plane swap") { const q = /^Now (\S+), was ([^.\s]+)\. (.*)$/.exec(b); return ["PLANE - " + (q ? q[2] + " to " + q[1] : nm), nm + ". " + (q ? q[3] : b)]; }
    if (k === ": inbound flight cancelled") return ["INBOUND CANCELLED - " + nm, b];
    if (k === " may leave late") return ["LIKELY LATE - " + nm, b];
    const v = { " cancelled": "CANCELLED", " diverted": "DIVERTED", " landed": "LANDED", " took off": "TOOK OFF", " pushed back": "LEFT THE GATE" }[k];
    if (v) return [v + " - " + nm, k === " pushed back" ? b.replace(/^Left the gate at /, "") : b];
  }
  let q = /^FAA: (\S+)$/.exec(title); if (q) return b === "Back to normal" ? ["FAA - " + q[1] + " back to normal", "No FAA delays there now"] : ["FAA - " + q[1] + " " + b.charAt(0).toLowerCase() + b.slice(1), "Reported by the FAA"];
  q = /^Weather at (\S+) when (.+)$/.exec(title); if (q) return ["WEATHER - " + b.replace(/\. Airport forecast$/, ""), q[1] + " when " + q[2] + ", airport forecast"];
  q = /^Weather at (\S+) looks better$/.exec(title); if (q) return ["WEATHER - " + q[1] + " looks better", b];
  q = /^Tight connection at (\S+)$/.exec(title); if (q) { const n = /^(\d+ min) between (.+)$/.exec(b); return n ? ["CONNECTION - " + n[1] + " at " + q[1], n[2]] : ["CONNECTION - too short at " + q[1], b]; }
  return [title, b];
}
async function notify(st, u, title, body, now, uid, as) {
  let changed = false;
  const id = crypto.randomUUID().slice(0, 13);
  for (const ep of (u.push || []).slice()) {
    const h = await sha(ep), sh = as || shown(title, body), msg = { id, title: sh[0], body: sh[1], t: now };
    await lock("pm:" + h, async () => { const q = ((await st.get("pm:" + h)) || []).filter((m) => now - m.t < PUSH_KEEP * 1000); q.push(msg); await st.put("pm:" + h, q.slice(-20)); });
    const z = await pushOne(st, ep, h, msg);
    u.pushLast = { at: now, id, code: z.code, why: z.why, host: new URL(ep).host };
    changed = true;
    if (z.gone) u.push = u.push.filter((x) => x !== ep);
    else if (z.retry) await st.put("ob:" + h + ":" + id, { uid: uid || "", ep, h, msg, n: 1, next: now + 60000 });
  }
  // what this person was told lately: used for the summary after a landing
  if (uid) await lock("pl:" + uid, async () => { const L = ((await st.get("pl:" + uid)) || []).filter((m) => now - m.t < 24 * 3600000); L.push({ id, title, body, t: now }); await st.put("pl:" + uid, L.slice(-40)); });
  return changed;
}
const ownerName = async (st, id, none = "", tail = "") => { const n = ((await st.get("u:" + id)) || {}).name || ""; return n && n !== "Owner" ? n + tail : none; };
// the newest notification that has reached none of this person's phones (nothing newer has arrived either). 0 = none.
async function unseen(st, v, now) {
  const Q = await Promise.all((v.push || []).map(async (e) => { const h = await sha(e), got = (await st.get("pd:" + h)) || 0; return ((await st.get("pm:" + h)) || []).filter((m) => now - m.t < PUSH_KEEP * 1000 && m.t > got && now - m.t > 120000); }));
  if (!Q.length) return 0;
  return Math.max(0, ...Q[0].filter((m) => Q.every((q) => q.some((x) => x.id === m.id))).map((m) => m.t));
}
async function pushOne(st, ep, h, msg) {
  let code = 0, why = "";
  const keys = await st.get("pk:" + h);
  try {
    let z = await sendPush(st, ep, { id: msg.id, title: msg.title, body: msg.body }, keys);
    if (keys && z.code >= 400 && z.code < 500 && ![404, 410, 429].includes(z.code)) z = await sendPush(st, ep, null, null);   // text refused: the phone can still ask for it
    code = z.code; why = z.why;
  } catch (e) { why = String(e).slice(0, 120); }
  const gone = code === 404 || code === 410;
  if (gone) { await st.delete("pm:" + h); await st.delete("pk:" + h); }
  return { code, why, gone, retry: !gone && (code === 0 || code === 429 || code >= 500) };
}
// Notifications the phone's service did not accept: tried again after 1, 5, 15 and then every 60 minutes, for 12 hours.
async function runOutbox(st, now) {
  const due = [...(await st.list({ prefix: "ob:" }))].filter(([, o]) => o.next <= now).slice(0, 10);
  await Promise.all(due.map(async ([k, o]) => {
    const q = (await st.get("pm:" + o.h)) || [], u = o.uid ? await st.get("u:" + o.uid) : null;
    // too old, already read on the phone, or the phone was taken off: nothing to send
    if (now - o.msg.t > PUSH_KEEP * 1000 || !q.some((m) => m.id === o.msg.id) || (o.uid && (!u || u.blocked || !(u.push || []).includes(o.ep)))) return st.delete(k);
    const z = await pushOne(st, o.ep, o.h, o.msg);
    if (z.retry) return st.put(k, { ...o, n: o.n + 1, next: now + ([1, 5, 15][o.n] || 60) * 60000 });
    if (z.gone && o.uid) await change(st, o.uid, (c) => { c.push = (c.push || []).filter((x) => x !== o.ep); });
    return st.delete(k);
  }));
  return due.length;
}
// After a landing: one summary of what was sent during the flight and has not reached any of this person's phones.
async function landed(st, uid, nm, since, now) {
  const u = await st.get("u:" + uid), sk = "ps:" + uid, S = (await st.get(sk)) || {};
  if (!u || !since || (S[nm] && now - S[nm] < 12 * 3600000)) return;
  const n2 = { [nm]: now }; for (const [k, t] of Object.entries(S)) if (now - t < 24 * 3600000) n2[k] = t;
  await st.put(sk, { ...n2, [nm]: now });
  const wait = [];
  for (const ep of u.push || []) wait.push(new Set(((await st.get("pm:" + (await sha(ep)))) || []).map((m) => m.id)));
  const own = [nm + " pushed back", nm + " took off", nm + " landed"];
  const miss = ((await st.get("pl:" + uid)) || []).filter((m) => m.t >= since && !own.includes(m.title) && wait.length && wait.every((w) => w.has(m.id)));
  if (!miss.length) return;
  // the newest of each kind: one departure time, one arrival time and one gate per flight, never an old one beside a newer one
  const last = new Map(), put = (k, v) => { last.delete(k); last.set(k, v); };
  for (const m of miss) {
    const q = /^(\S+ \S+) (delayed|time changed|arrives late|arrival time changed)$/.exec(m.title), g = /^(\S+ \S+) (arrival gate|gate)( changed| assigned)?$/.exec(m.title);
    if (q) for (const part of m.body.split(" \u00b7 ")) put(q[1] + part.slice(0, 7), [partHead(part) || "TIME - " + q[1], q[1] + ": " + part]);
    else { const w = shown(m.title, m.body); put(g ? g[1] + g[2] : m.title, [w[0], w[0] + " \u00b7 " + w[1]]); }
  }
  const V = [...last.values()].reverse(), L = V.map((x) => x[1]);
  let txt = L[0].slice(0, 150), i = 1; while (i < L.length && (txt + "; " + L[i]).length <= 145) txt += "; " + L[i++];
  await tell(st, uid, "While " + nm + " was in the air", txt + (i < L.length ? "; +" + (L.length - i) + " more" : ""), now, [V[0][0] + (L.length > 1 ? ", and " + (L.length - 1) + " more" : ""), "While " + nm + " was in the air: " + txt + (i < L.length ? "; +" + (L.length - i) + " more" : "")]);
}
// Notify one person by id. The record is read again after sending, so nothing that person changed meanwhile is overwritten.
// ---- Family roles. A traveler has a trip of their own. A follower sees the trip of the person they follow and is told about it at the
// level that was picked: "all", "important" (delays, takeoff, landing, connection, cancelled) or "landing" (landed, cancelled or diverted).
const isFol = (u) => !!u && u.role === "f" && !!u.fol, LVL = ["all", "important", "landing"];
async function tripOf(st, id, u) {
  const w = u || (await st.get("u:" + id));
  if (!isFol(w)) return st.get("t:" + id);
  const f = await st.get("u:" + w.fol), t = f && !f.blocked ? await st.get("t:" + w.fol) : null;
  return { flights: (t && t.flights) || [], trip: (t && t.trip) || null, watch: [], ts: (t && t.ts) || 0 };
}
export function wants(u, title) {
  if (!isFol(u)) return true;
  if (/ was in the air$/.test(title)) return false;   // the summary is for the person on the plane
  if (/^\S+ \S+ (landed|cancelled|diverted)$/.test(title) || /diverted/i.test(title)) return true;
  if (u.lvl === "landing") return false;
  return u.lvl === "all" || / (took off|delayed|arrives late|may leave late)$|onnection|cancelled/.test(title);
}
async function tell(st, uid, title, body, now, as) {
  { const w = await st.get("u:" + uid); if (!wants(w, title)) return false; }
  return lock("tell:" + uid, async () => {
    const u = await st.get("u:" + uid);
    if (!u || u.blocked || !(u.push || []).length) return false;
    const before = u.push.slice();
    if (!(await notify(st, u, title, body, now, uid, as))) return false;
    if (u.pushLast && u.pushLast.code >= 200 && u.pushLast.code < 300) await safely(() => track.told(st, uid, title, String(body || ""), now));
    const gone = before.filter((x) => !u.push.includes(x));
    await change(st, uid, (c) => { c.pushLast = u.pushLast; if (gone.length) c.push = (c.push || []).filter((x) => !gone.includes(x)); });
    return true;
  });
}
const change = (st, uid, fn) => lock("u:" + uid, async () => { const c = await st.get("u:" + uid); if (c) { fn(c); await st.put("u:" + uid, c); } });
function faaState(ev) {
  const m = {};
  for (const a of Array.isArray(ev) ? ev : []) {
    const parts = [], keys = [];
    if (a.groundStop) { keys.push("gs"); parts.push("Ground stop" + (a.groundStop.impactingCondition ? " (" + a.groundStop.impactingCondition + ")" : "")); }
    if (a.groundDelay) { keys.push("gd"); parts.push("Ground delay program" + (a.groundDelay.impactingCondition ? " (" + a.groundDelay.impactingCondition + ")" : "")); }
    if (a.departureDelay) { keys.push("dd"); parts.push("Departure delays"); }
    if (a.arrivalDelay) { keys.push("ad"); parts.push("Arrival delays"); }
    if (keys.length) m[a.airportId] = { key: keys.join("+"), text: parts.join(", ") };
  }
  return m;
}
const t12 = (o) => { const m = /(\d\d):(\d\d)/.exec(((o && o.local) || "").split(" ")[1] || ""); if (!m) return ""; return m[1] + ":" + m[2]; };   // 24-hour, like everywhere in the app
const fk = (f) => f.c + f.n + "_" + f.date;
// The person tapped Refresh and their app got this answer: remember its times as seen, so the background check does not
// send a notification for a change they are already looking at.
async function markSeen(st, id, fm, now) {
  try {
    const tr = await tripOf(st, id), f = ((tr && tr.flights) || []).find((q) => q.c === fm[1] && q.n === fm[2] && q.date === fm[3]);
    const r = f && (await st.get(flKey(f)));
    if (!r || !r.u) return;
    await lock("a:" + id, async () => { const A = (await st.get("a:" + id)) || {}, s = A[fk(f)] || {}; flNews(r, f, s); s.rt = r.u; A[fk(f)] = s; await st.put("a:" + id, A); });
  } catch (e) {}
}
// ---- One record per flight, shared by everyone who has it on a trip. It is looked up once however many people follow it, and an
// answer that anyone's app fetched (a Refresh, for example) lands in the same record. Each person is then told only what is new to them.
const flKey = (f) => "fl:" + f.c + f.n + "_" + f.date + ":" + f.o + f.d;
const offOf = (o) => { const m = /([+-])(\d\d):(\d\d)$/.exec((o && o.local) || ""); return m ? (m[1] === "-" ? -1 : 1) * (+m[2] * 60 + +m[3]) : 0; };
const locOf = (a) => { const l = a && a.location, la = l && +l.lat, lo = l && +l.lon; return l && isFinite(la) && isFinite(lo) ? [la, lo] : APLL[a && a.iata] || null; };
// The main source puts the takeoff in its departure time (UA 1611, 2026-12-31: departure 14:52, runway 14:53, left the gate 14:39). When the
// two are within 2 minutes and in the past, the plane is up, and nothing is known about when it left the gate.
const tookOff = (D, now) => { const a = utc(D && D.revisedTime), w = utc(D && D.runwayTime); return a && w && w <= now && Math.abs(a - w) <= 2 * 60000 ? w : 0; };
// the main source's answer for one flight, reduced to what can change
function flightOf(list, f) {
  const dep = Date.parse(f.dep) || 0;
  const L = (Array.isArray(list) ? list : []).filter((x) => !x.isCargo && x.departure && x.arrival && (x.departure.airport || {}).iata === f.o && (x.arrival.airport || {}).iata === f.d);
  const x = L.find((x) => utc(x.departure.scheduledTime) === dep) || L[0];
  if (!x) return null;
  const D = x.departure, R = x.arrival, S = String(x.status || "").replace(/ /g, "");
  return { s: /^Cancel/.test(S) ? "x" : S === "Diverted" ? "dv" : S === "Arrived" ? "arr" : ["Departed", "EnRoute", "Approaching"].includes(S) || tookOff(D, Date.now()) ? "air" : "gnd",
    sD: utc(D.scheduledTime) || dep, eD: utc(D.revisedTime) || utc(D.scheduledTime) || dep, sA: utc(R.scheduledTime) || 0, eA: utc(R.revisedTime) || utc(R.scheduledTime) || Date.parse(f.arr) || 0,
    gate: D.gate || "", gateD: R.gate || "", belt: R.baggageBelt || "", reg: tailOf((x.aircraft || {}).reg), oD: offOf(D.scheduledTime), oA: offOf(R.scheduledTime), st: S, rwD: utc(D.runwayTime) || 0, rwA: utc(R.runwayTime) || 0, lD: locOf(D.airport), lA: locOf(R.airport) };
}
const tailOf = (t) => String(t || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
// the second source's answer for the same flight
const faOf = (g, now) => { const T = (x) => (x ? Date.parse(x) || 0 : 0); return { at: now, out: T(g.out_a), s: g.cancelled ? "x" : g.diverted ? "dv" : g.in_a ? "arr" : g.out_a || g.off_a ? "air" : "gnd", sD: T(g.out_s), eD: T(g.out_a || g.out_e || g.out_s), sA: T(g.in_s), eA: T(g.in_a || g.in_e || g.in_s), gate: g.gate_o || "", gateD: g.gate_d || "", belt: g.bag || "", reg: tailOf(g.reg),
  oD: tzOff(g.out_s || now, g.otz || "UTC") || 0, oA: tzOff(g.in_s || now, g.dtz || "UTC") || 0 }; };
// One view of the flight out of both sources (m = main, fa = second). The main source leads. The second one fills what the main
// source has left empty, is believed when it knows the flight has left, landed or was cancelled, and its times are used when they
// are under 2 hours old and at least 3 minutes later than what the main source says, or when the main source has only the schedule.
// When such a look gets too old and the main source has not moved, the time stays: an old answer is not news of an on-time flight.
function flView(r, now) {
  const m = r.m || (r.fa && { ...r.fa }), a = r.fa, v = { ...r }, rank = { gnd: 0, air: 1, arr: 2, dv: 2, x: 3 };
  if (!m) return v;
  const fresh = a && now - a.at < 120 * 60000, st0 = a && rank[a.s] > rank[m.s] ? a.s : m.s;
  v.s = r.s && rank[r.s] > rank[st0] && r.s !== "x" ? r.s : st0;   // a flight that has left does not go back to waiting
  const pick = (k, sch) => {
    const mv = m[k], av = a && a[k], late = av && av - m[sch] >= 180000 && av >= mv + 180000, only = av && mv === m[sch] && Math.abs(av - mv) >= 180000 && k === "eA";
    if (r.m && fresh && (late || only)) return [av, "fa", mv];
    if (r.m && !fresh && r["f" + k] === "fa" && r["w" + k] === mv) return [r[k], "fa", mv];
    return [mv, r.m ? "m" : "fa", mv];
  };
  [v.eD, v.feD, v.weD] = pick("eD", "sD"); if (r.m && a && a.out) { v.eD = a.out; v.feD = "fa"; }   // it has left the gate: that time stands, the main source may go on to show the takeoff
  [v.eA, v.feA, v.weA] = pick("eA", "sA");
  Object.assign(v, { sD: m.sD, sA: m.sA, gate: m.gate || (a && a.gate) || r.gate || "", gateD: m.gateD || (a && a.gateD) || r.gateD || "", belt: m.belt || (a && a.belt) || r.belt || "",
    // a tail the main source changes by itself is not believed until the second source names it too
    reg: (a && a.reg) || r.reg || m.reg, tD: hhmm(v.eD, m.oD), tA: hhmm(v.eA, m.oA), oD: m.oD, oA: m.oA, lD: m.lD || r.lD || APLL[r.f && r.f.o] || null, lA: m.lA || r.lA || APLL[r.f && r.f.d] || null });
  return v;
}
async function flSave(st, f, list, now, byAlert) {
  const m = flightOf(list, f); if (!m) return null;
  return lock(flKey(f), async () => {
    const old = (await st.get(flKey(f))) || {};
    // the second source may have been asked before this record was opened: what it said then counts too
    if (!old.fa) { const c = await st.get("fac:" + f.c + f.n + "_" + f.date), g = c && c.v && c.v.found && c.v.flight; if (g && c.at && (!g.o || g.o === f.o) && (!g.d || g.d === f.d || g.diverted)) { old.fa = faOf(g, c.at); await safely(() => track.second(st, f.c + f.n, f.date, g, c.at, (t, z) => tzOff(t || now, z || "UTC"))); } }
    const rec = flView({ ...old, m, f: { c: f.c, n: f.n, o: f.o, d: f.d, date: f.date, dep: f.dep, arr: f.arr }, t: now, u: now, tried: byAlert ? old.tried || 0 : now }, now);   // an alert does not postpone the regular check
    await st.put(flKey(f), rec);
    return rec;
  });
}
// Has this flight left the gate, as far as anything here knows? Returns when (0 = no). A "departure time" that moves after that is the
// takeoff or a late echo, never a delay: UA 1611 on 2026-12-31 left at 14:39, 2 min early, and was told as "Departs 14:52 (+11 min)".
async function leftGate(st, c, n, date, o, d, dep, to) {
  const F = await st.get("fac:" + c + n + "_" + date), g = F && F.v && F.v.found && F.v.flight;
  if (g && (g.out_a || g.off_a) && (!g.o || g.o === o)) return Date.parse(g.out_a || g.off_a) || 0;
  for (const [, q] of await st.list({ prefix: "lv:" })) if (q.nm === c + " " + n && q.O.c === o && q.D.c === d && (dep ? Math.abs(q.dep - dep) < 6 * 3600000 : new Date(q.dep + (q.O.off || 0) * 60000).toISOString().slice(0, 10) === date) && (q.ev.off || (q.ev.push && !(to > Date.now() + 2 * 60000)))) return q.ev.push || q.ev.off;   // seen moving away, but the airline now names a later time still to come: it may have gone back, so that is told
  return 0;
}
// What the second source found, whoever asked and for whatever reason: into the same record, so it is pushed like any other change.
async function faFeed(st, fac, g, now) {
  const k0 = String(fac).replace(/^fac:/, "");
  await safely(() => track.second(st, k0.split("_")[0], k0.split("_")[1], g, now, (t, z) => tzOff(t || now, z || "UTC")));
  for (const [k, q] of await st.list({ prefix: "fl:" + k0 + ":" })) {
    if (!q.f || (g.o && g.o !== q.f.o) || (g.d && g.d !== q.f.d && !g.diverted)) continue;
    await lock(k, async () => { const old = (await st.get(k)) || q; await st.put(k, flView({ ...old, fa: faOf(g, now), u: now }, now)); });
  }
}
// an answer fetched by someone's app: give it to the shared record of every followed flight it is about
async function flFeed(st, path, txt, now) {
  const m = /^\/flights\/number\/([A-Z0-9]{2})(\d{1,4})\/(\d{4}-\d\d-\d\d)$/.exec(path);
  if (!m) return;
  try { const L = await st.list({ prefix: "fl:" + m[1] + m[2] + "_" + m[3] + ":" }); if (!L.size) return; const list = JSON.parse(txt); for (const [, r] of L) if (r.f) await flSave(st, r.f, list, now); } catch (e) {}
}
// a trip flight refreshed before the server has looked at it: open its record, so what this person has just seen is kept
async function flOpen(st, id, fm) {
  const tr = await tripOf(st, id), f = ((tr && tr.flights) || []).find((q) => q.c === fm[1] && q.n === fm[2] && q.date === fm[3]);
  if (f && !(await st.get(flKey(f)))) await st.put(flKey(f), { f: { c: f.c, n: f.n, o: f.o, d: f.d, date: f.date, dep: f.dep, arr: f.arr } });
}
// when a flight is due for a look: from 48 hours before departure every 6 hours, from 24 every 2, from 6 every 15 minutes, in the last 2 hours every 10, in the air every 20 minutes
function flDue(r, f, now) {
  const dep = Date.parse(f.dep) || 0;
  if (!dep || r.s === "x" || r.s === "arr" || r.s === "dv") return false;
  const h = ((r.eD || dep) - now) / 3600000, air = r.s === "air";
  if (air ? now > (r.eA || Date.parse(f.arr) || dep) + 3600000 : h > 48 || now > dep + 8 * 3600000) return false;
  return now - (r.tried || 0) >= (air ? 20 : h > 24 ? 360 : h > 6 ? Math.min(120, Math.max(15, (h - 6) * 60)) : h > 2 ? 15 : 10) * 60000;
}
async function runFlights(env, st, now, people) {
  const all = new Map();
  for (const p of people) if (alertsOn(p.u, p.id)) for (const f of p.flights) if (!all.has(flKey(f))) all.set(flKey(f), f);
  const have = await st.list({ prefix: "fl:" });
  for (const [k, r] of have) if (!all.has(k) && now - (r.u || r.t || r.tried || 0) > 12 * 3600000) await st.delete(k);
  const due = [...all].filter(([k, f]) => flDue(have.get(k) || {}, f, now)).sort((a, b) => ((have.get(a[0]) || {}).tried || 0) - ((have.get(b[0]) || {}).tried || 0)).slice(0, 3);
  // background checks stop at 80% of the day and of the month, so people opening the app still get answers
  const left = Math.floor(Math.min(ALL_CAP * 0.8 - (await allUsed(st, now)), MONTH_UNITS * 0.8 - (await monthUsed(st, now))) / 2);
  await Promise.all(due.slice(0, Math.max(0, left)).map(async ([k, f]) => {
    const path = "/flights/number/" + f.c + f.n + "/" + f.date, qs = "?dateLocalRole=Both";
    let rec = null;
    try {
      const r = await tfetch(UP + path + qs, { headers: { "x-api-market-key": env.FLIGHT_KEY, accept: "application/json" } });
      const txt = await r.text();
      await addTotal(st, now, 2, r.ok);
      if (r.ok) { cset(path + qs, { status: 200, body: txt, ct: "application/json" }); const r0 = await st.get(k), on = ((await st.get("sb:" + f.c + f.n)) || {}).id; rec = await flSave(st, f, JSON.parse(txt), now); if (on && rec) { const ch = newsOf(r0, rec); if (ch.length) await tally(st, now, "check", f.c + " " + f.n, ch); } await logFlight(st, now, path, txt); }
    } catch (e) { if (e && e.name === "TimeoutError") await addTotal(st, now, 2, true); }   // may still be charged, so it is counted
    if (!rec) await st.put(k, { ...((await st.get(k)) || {}), tried: now });   // no answer: the next try keeps the normal pace
  }));
  return all;
}
// ---- The server follows a trip by itself, whether or not anyone opens the app.
const APLL = {COS:[38.81,-104.7],LIT:[34.73,-92.22],OKC:[35.39,-97.6],TUL:[36.2,-95.89],DSM:[41.53,-93.66],GRR:[42.88,-85.52],SDF:[38.17,-85.74],PWM:[43.65,-70.31],ROC:[43.12,-77.67],TYS:[35.81,-83.99],GSP:[34.9,-82.22],MSN:[43.14,-89.34],ELP:[31.81,-106.38],RNO:[39.5,-119.77],GEG:[47.62,-117.53],ATL:[33.64,-84.43],AUS:[30.19,-97.67],BNA:[36.12,-86.68],BOS:[42.36,-71.01],BWI:[39.18,-76.67],CLE:[41.41,-81.85],CLT:[35.21,-80.94],CMH:[40.0,-82.89],CVG:[39.05,-84.66],DAL:[32.85,-96.85],DCA:[38.85,-77.04],DEN:[39.86,-104.67],DFW:[32.9,-97.04],DTW:[42.21,-83.35],EWR:[40.69,-74.17],FLL:[26.07,-80.15],HNL:[21.32,-157.92],HOU:[29.65,-95.28],IAD:[38.95,-77.46],IAH:[29.98,-95.34],IND:[39.72,-86.29],JFK:[40.64,-73.78],LAS:[36.08,-115.15],LAX:[33.94,-118.41],LGA:[40.78,-73.87],MCI:[39.3,-94.71],MCO:[28.43,-81.31],MDW:[41.79,-87.75],MEM:[35.04,-89.98],MIA:[25.79,-80.29],MKE:[42.95,-87.9],MSP:[44.88,-93.22],MSY:[29.99,-90.26],OAK:[37.72,-122.22],ORD:[41.98,-87.9],PBI:[26.68,-80.1],PDX:[45.59,-122.6],PHL:[39.87,-75.24],PHX:[33.43,-112.01],PIT:[40.49,-80.23],RDU:[35.88,-78.79],RSW:[26.54,-81.76],SAN:[32.73,-117.19],SAT:[29.53,-98.47],SEA:[47.45,-122.31],SFO:[37.62,-122.38],SJC:[37.36,-121.93],SLC:[40.79,-111.98],SMF:[38.7,-121.59],SNA:[33.68,-117.87],STL:[38.75,-90.37],TPA:[27.98,-82.53],ASE:[39.22,-106.87],BTV:[44.47,-73.15],SYR:[43.11,-76.11],GSO:[36.1,-79.94],ILM:[34.27,-77.9],AVL:[35.44,-82.54],CHS:[32.9,-80.04],SAV:[32.13,-81.2],JAX:[30.49,-81.69],RIC:[37.51,-77.32],ORF:[36.89,-76.2],BUF:[42.94,-78.73],ALB:[42.75,-73.8],BDL:[41.94,-72.68],PVD:[41.72,-71.43],OMA:[41.3,-95.89],ABQ:[35.04,-106.61],TUS:[32.12,-110.94],BOI:[43.56,-116.22],ANC:[61.17,-150.0],OGG:[20.9,-156.43]};
const ICAO3 = { UA: "UAL", DL: "DAL", AA: "AAL", WN: "SWA", B6: "JBU", AS: "ASA", NK: "NKS", F9: "FFT", G4: "AAY", HA: "HAL", SY: "SCX", MX: "MXY", AC: "ACA", BA: "BAW", LH: "DLH", AF: "AFR", KL: "KLM", EK: "UAE", QR: "QTR", NZ: "ANZ", AM: "AMX", AV: "AVA" };
const csOf = (id) => { const m = /^([A-Z0-9]{2})\s?(\d{1,4})$/.exec(String(id || "").toUpperCase()); return m && ICAO3[m[1]] ? ICAO3[m[1]] + m[2] : ""; };
// The plane of each flight in its last 6 hours: found from the flight's tail number and handed to the plane lane, which looks at
// the free signal. When an app has already done this, only missing followers are added. The flight that brings the plane is found
// once from the tail (2 units, at most 3 tries) and looked at up to 3 times by number, only when the free signal has not seen it.
async function followPlanes(env, st, now, people, all) {
  const lvs = [...(await st.list({ prefix: "lv:" }))];
  for (const [k, f] of all) {
    let r = await st.get(k); if (!r || !r.sD || ["x", "arr", "dv"].includes(r.s)) continue;
    const h = (r.eD - now) / 3600000;
    if (h > 6 || now > (r.eA || r.eD) + 3600000 || !r.lD || !r.lA) continue;
    const subs = {}; for (const p of people) if (alertsOn(p.u, p.id) && p.flights.some((q) => flKey(q) === k) && Object.keys(subs).length < 20) subs[p.id] = 1;
    const nm = f.c + " " + f.n, mine = lvs.filter(([, q]) => q.nm === nm && q.O.c === f.o && q.D.c === f.d && Math.abs(q.dep - r.sD) < 6 * 3600000).sort((a, b) => (b[1].regAt || 0) - (a[1].regAt || 0))[0];
    const O = { c: f.o, lat: r.lD[0], lon: r.lD[1], off: r.oD }, D = { c: f.d, lat: r.lA[0], lon: r.lA[1], off: r.oA };
    if (mine) { const miss = Object.keys(subs).filter((x) => !mine[1].subs[x]); if (miss.length) { const q = await st.get(mine[0]); if (q) { for (const x of miss) q.subs[x] = 1; await st.put(mine[0], q); } } }
    const swapped = r.reg && (await st.get("lvs:" + r.reg + ":" + f.o + f.d));
    if (r.reg && r.reg.length >= 3 && !(swapped && Math.abs(swapped.dep - r.sD) < 6 * 3600000) && (!mine || (mine[1].srv && tailOf(mine[1].reg) !== r.reg && !mine[1].ev.off))) {
      const nk = "lv:" + r.reg + ":" + f.o + f.d;
      if (!(await st.get(nk))) await st.put(nk, { reg: r.reg, O, D, dep: r.sD, arr: r.sA || r.sD + 3 * 3600000, nm, subs: { ...(mine ? mine[1].subs : {}), ...subs }, ev: {}, st: {}, last: null, cs: csOf(f.c + f.n), regAt: now, fromH: 5, srv: 1, exp: Math.max(r.sA || r.sD, now) + 4 * 3600000 });
      if (mine && mine[0] !== nk) await st.delete(mine[0]);
    }
    if (r.s === "gnd") await inbound(env, st, now, k, f, mine && mine[1], subs, O, D);
  }
  // a plane the server put there itself is dropped when its flight is on nobody's trip any more
  for (const [lk, q] of lvs) if (q.srv && ![...all.values()].some((f) => f.c + " " + f.n === q.nm && f.o === q.O.c && f.d === q.D.c)) await st.delete(lk);
}
const spend = async (st, now, n) => (await allUsed(st, now)) + n <= ALL_CAP * 0.8 && (await monthUsed(st, now)) + n <= MONTH_UNITS * 0.8;
async function adbGet(env, st, now, path, fk0) {
  if (!(await spend(st, now, 2))) return null;
  const qs = "?dateLocalRole=Both", c = cget(path + qs, 120);
  if (c && c.status === 200) return JSON.parse(c.body);
  try {
    const x = await tfetch(UP + path + qs, { headers: { "x-api-market-key": env.FLIGHT_KEY, accept: "application/json" } }), txt = await x.text();
    await addTotal(st, now, 2, x.ok); if (x.ok && fk0) await safely(() => track.cost(st, fk0.split("_")[0], fk0.split("_")[1], 2, 0));
    if (!x.ok || !txt.trim()) return null;
    cset(path + qs, { status: 200, body: txt, ct: "application/json" });
    return JSON.parse(txt);
  } catch (e) { if (e && e.name === "TimeoutError") await addTotal(st, now, 2, true); return null; }
}
async function inbound(env, st, now, k, f, lv, subs, O, D) {
  const r = await st.get(k); if (!r) return;
  const I = r.inb ? { ...r.inb } : { n: 0, at: 0, c: 0 }, was = JSON.stringify(I), mins = (r.eD - now) / 60000;
  if (mins > 300) return;
  const fac = await st.get("fac:" + f.c + f.n + "_" + f.date), fi = fac && fac.v && fac.v.found && fac.v.flight.inbound, okId = fi && /^[A-Z0-9]{2}\d{1,4}$/.test(fi.ident || "") && (!fi.reg || !r.reg || tailOf(fi.reg) === r.reg);
  // Approved by Eyal on 2026-12-30: while the flight that brings the plane is on its way, FlightAware is asked for its arrival every
  // 20 minutes (one call each, once for everyone), at most 14 times per trip flight. It stops for the day at 22 calls and for the month
  // at $3.50, so the checks of the trip flight itself always have room under the same $4.50 cap.
  const faAsk = async () => {
    const b = (await st.get("fa")) || {}, ident = csOf(I.id), same = b.month === faMonth(now);
    if (!env.FA_KEY || !ident || I.done || I.cx || (I.fn || 0) >= 14 || now - (I.fat || 0) < 20 * 60000 || (same && (b.spent || 0) >= 3.5) || (b.day === day(now) && (b.dcalls || 0) >= 22)) return;
    const gone = I.outA || (lv && lv.ev.in_off) || (I.out && now > I.out + 5 * 60000);
    if (!gone || now > (I.in_e || I.in_s || now) + 3 * 3600000) return;
    I.fn = (I.fn || 0) + 1; I.fat = now;
    const a = await faGet(st, env, now, "/flights/" + (I.fid ? encodeURIComponent(I.fid) : ident) + "?max_pages=1", fk(f));
    const g = ((a.j && a.j.flights) || []).filter((g) => (g.destination || {}).code_iata === f.o && Math.abs((Date.parse(g.scheduled_in || g.scheduled_on || 0) || 0) - (I.in_s || I.in_e)) < 4 * 3600000)[0];
    if (!g) return;
    const T = (x) => (x ? Date.parse(x) || 0 : 0), e = T(g.actual_in) || T(g.estimated_in) || T(g.estimated_on) || T(g.scheduled_in);
    I.fid = g.fa_flight_id || I.fid; I.outA = T(g.actual_out) || T(g.actual_off) || 0; if (!I.outA) I.out = T(g.estimated_out) || I.out;
    if (e) { I.in_e = e; I.fe = e; } I.fok = now; I.done = g.actual_in ? 1 : 0; I.cx = g.cancelled ? 1 : 0;
    I.fv = { out_a: g.actual_out || g.actual_off || null, off_a: g.actual_off || null, in_e: g.estimated_in || g.estimated_on || null, in_a: g.actual_in || null, reg: g.registration || "", status: g.status || "" };
  };
  const take = (y) => { const D0 = y.departure, R = y.arrival; Object.assign(I, { id: String(y.number || "").replace(/\s/g, "").toUpperCase(), from: (D0.airport || {}).iata || "", out: utc(D0.revisedTime) || utc(D0.scheduledTime) || 0, date: String((D0.scheduledTime || {}).local || "").slice(0, 10), in_s: utc(R.scheduledTime) || 0, in_e: utc(R.revisedTime) || utc(R.scheduledTime) || 0, done: /^Arrived/.test(y.status || "") ? 1 : 0, cx: /^Cancel/.test(y.status || "") ? 1 : 0, chk: now }); };
  const toMe = (L) => (Array.isArray(L) ? L : []).filter((y) => !y.isCargo && y.departure && y.arrival && (y.arrival.airport || {}).iata === f.o && utc(y.arrival.scheduledTime) && utc(y.arrival.scheduledTime) < r.sD && utc(y.arrival.scheduledTime) > r.sD - 12 * 3600000).sort((a, b) => utc(b.arrival.scheduledTime) - utc(a.arrival.scheduledTime))[0];
  if (I.reg && r.reg && I.reg !== r.reg) { for (const q of Object.keys(I)) delete I[q]; Object.assign(I, { n: 0, at: 0, c: 0 }); }   // another plane: start again
  if (!I.id && okId) Object.assign(I, { id: fi.ident, from: fi.o || "", in_s: Date.parse(fi.in_e) || 0, in_e: Date.parse(fi.in_a || fi.in_e) || 0, out: Date.parse((fi.hop || {}).out_e || (fi.hop || {}).out_s) || 0, date: (fi.hop || {}).date || f.date, done: fi.in_a ? 1 : 0, reg: r.reg || "", chk: fac.at || now });
  if (!I.id && r.reg && I.n < 3 && now - I.at > 45 * 60000) {
    I.n++; I.at = now;
    const y = toMe(await adbGet(env, st, now, "/flights/reg/" + r.reg + "/" + f.date, fk(f)));
    if (y) { take(y); I.reg = r.reg; }
  }
  // no tail number yet, but the flight that brings the plane is named: the plane lane finds the tail from its signal
  if (!r.reg && !lv && I.id && csOf(I.id)) {
    const wk = "tw:" + (f.c + f.n) + ":" + f.o + f.d + ":" + csOf(I.id), P = APLL[I.from], w = await st.get(wk), done = await st.get("twr:" + wk.slice(3));
    if (!w && !(done && Math.abs(done.dep - r.sD) < 6 * 3600000)) await st.put(wk, { subs, ics: csOf(I.id), O, D, dep: r.sD, arr: r.sA || r.sD + 3 * 3600000, nm: f.c + " " + f.n, idep: I.out || now, ilat: P ? P[0] : null, ilon: P ? P[1] : null, ...(csOf(f.c + f.n) ? { cs: csOf(f.c + f.n) } : {}) });
  }
  if (I.id) await faAsk();
  if (I.id) {
    const L = lv && lv.last, faNow = I.fok && now - I.fok < 30 * 60000, m = /^([A-Z]{3})0*(\d+)$/.exec(csOf(I.id));
    if (lv && (lv.ev.in_land || lv.ev.in_park)) { I.done = 1; if (lv.ev.in_land) I.in_e = lv.ev.in_land; }
    // on its way under its own flight number: distance and speed give an estimate for free
    else if (!faNow && L && !L.g && now - L.t < 15 * 60000 && landEst(L, O, L.t) && m && new RegExp("^" + m[1] + "0*" + m[2] + "[A-Z]?$").test(L.cs || "")) { I.in_e = landEst(L, O, L.t); I.sig = now; }
    else if (!faNow && !I.done && I.c < 3 && I.date && now - (I.sig || 0) > 20 * 60000 && ((I.out && now > I.out + 15 * 60000 && now - I.chk > 30 * 60000) || (mins < 75 && now - I.chk > 45 * 60000))) {
      I.c++; I.chk = now;
      const y = toMe(await adbGet(env, st, now, "/flights/number/" + I.id + "/" + I.date, fk(f)));
      if (y) { const keep = { reg: I.reg, n: I.n, at: I.at, c: I.c }; take(y); Object.assign(I, keep); }
    }
  }
  if (JSON.stringify(I) !== was) await lock(k, async () => { const c = await st.get(k); if (c) await st.put(k, { ...c, inb: I }); });
}
// ---- Airline alerts (suggestion 11). Approved by Eyal on 2026-12-30: one move of 100 units into AeroDataBox alert credits, 1 credit per
// update, stops at zero and is never filled again by itself. The regular checks stay as they are; alerts only bring news sooner.
const ALERT_UNITS = 100, ALERT_PER_FLIGHT = 40, SELF = "https://travel-relay.eyal-6ba.workers.dev";
const hookUrl = async (st) => { let k = await st.get("whkey"); if (!k) { k = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, ""); await st.put("whkey", k); } return SELF + "/wh/" + k; };   // the address is the password: made here, never shown
const adbApi = (env, method, path, body) => tfetch(UP + "/subscriptions" + path, { method, headers: { "x-api-market-key": env.FLIGHT_KEY, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
const jOf = async (x) => { try { return JSON.parse(await x.text()); } catch (e) { return null; } };
const setBal = (st, now, b, code) => lock("wh", async () => st.put("wh", { ...((await st.get("wh")) || {}), at: now, code, ...(b && typeof b.creditsRemaining === "number" ? { bal: b.creditsRemaining } : {}) }));
const newsOf = (a, b) => { const o = []; if (!a || !a.sD) return o; if (a.s !== b.s) o.push("status"); if (Math.abs((a.eD || 0) - (b.eD || 0)) >= 60000) o.push("departure"); if (Math.abs((a.eA || 0) - (b.eA || 0)) >= 60000) o.push("arrival"); if ((a.gate || "") !== (b.gate || "")) o.push("gate"); if ((a.gateD || "") !== (b.gateD || "")) o.push("arrival gate"); if ((a.belt || "") !== (b.belt || "")) o.push("belt"); if ((a.reg || "") !== (b.reg || "")) o.push("tail"); return o; };
// who was first with a piece of news while alerts were on: the alert, or the regular check
const tally = (st, now, who, nm, ch, lag) => lock("wht", async () => { const T = (await st.get("wht")) || { got: 0, alert: 0, check: 0, log: [] }; if (who === "alert") T.got++; if (ch.length) { T[who]++; T.log = [...T.log, { t: now, who, nm, ch, ...(lag == null ? {} : { lagS: lag }) }].slice(-30); } await st.put("wht", T); });
async function runHooks(env, st, now, all) {
  if (!env.FLIGHT_KEY) return;
  const need = new Map(), subs = await st.list({ prefix: "sb:" });
  for (const [k, f] of all) {
    const r = await st.get(k); if (!r || !r.sD || !["gnd", "air"].includes(r.s)) continue;
    if (now > r.eD - 12 * 3600000 && now < (r.s === "air" ? (r.eA || r.eD) + 3600000 : r.eD + 8 * 3600000)) need.set("sb:" + f.c + f.n, f);
  }
  // flights that are over, or that used their share: the alert is taken off, so nothing more is paid for them
  for (const [k, q] of subs) {
    const over = !need.has(k), full = (q.n || 0) >= ALERT_PER_FLIGHT;
    if ((!over && !full) || now - (q.delAt || 0) < 10 * 60000) continue;
    if (q.id) { let c = 0; try { c = (await adbApi(env, "DELETE", "/webhook/" + encodeURIComponent(q.id))).status; } catch (e) {} if (!((c >= 200 && c < 300) || c === 404)) { await change0(st, k, { delAt: now, code: c }); continue; } }
    if (over) await st.delete(k); else if (q.id) await change0(st, k, { id: "", off: 1 });
  }
  if (!need.size) return;
  const R = (await st.get("whr")) || { st: "", n: 0, at: 0 };
  let W = (await st.get("wh")) || {};
  if (now - (W.at || 0) > 30 * 60000 || (R.st === "sent" && now - (W.at || 0) > 5 * 60000)) { try { const x = await adbApi(env, "GET", "/balance"); await setBal(st, now, await jOf(x), x.status); } catch (e) { await setBal(st, now, null, 0); } W = (await st.get("wh")) || {}; }
  if (R.st === "sent" && W.bal > 0) await st.put("whr", { ...R, st: "ok" });
  if (!R.st || (R.st === "no" && R.n < 3 && now - R.at > 3600000)) {
    if ((await monthUsed(st, now)) + ALERT_UNITS > MONTH_UNITS) return;
    await st.put("whr", { st: "sent", n: R.n + 1, at: now });   // written before asking: an answer that gets lost can never move the units twice
    try {
      const x = await adbApi(env, "POST", "/balance/refill", { credits: ALERT_UNITS }), j = await jOf(x);
      await st.put("whr", { st: x.ok ? "ok" : "no", n: R.n + 1, at: now, code: x.status, ...(x.ok ? {} : { why: String((j && (j.message || j.error)) || "").slice(0, 120) }) });
      if (!x.ok) return;
      await countMoved(st, now, ALERT_UNITS);
      await setBal(st, now, j && typeof j.creditsRemaining === "number" ? j : { creditsRemaining: ALERT_UNITS }, x.status); W = (await st.get("wh")) || {};
    } catch (e) { await countMoved(st, now, ALERT_UNITS); return; }
  } else if (R.st !== "ok" && !(W.bal > 0)) return;
  if (!(W.bal > 0)) return;
  for (const [k] of need) {
    const q = (await st.get(k)) || { n: 0, tries: 0, at: 0 };
    if (q.id || q.off || q.tries >= 3 || (q.tries && now - q.at < 30 * 60000)) continue;
    const num = k.slice(3), to = await hookUrl(st); let id = "", code = 0;
    try {
      if (q.tries) { const L = await jOf(await adbApi(env, "GET", "/webhook")); const m = (Array.isArray(L) ? L : []).find((y) => String((y.subject || {}).id || "").replace(/\s/g, "").toUpperCase() === num && JSON.stringify(y.subscriber || {}).includes(to)); if (m) { id = m.id; code = 200; } }   // made last time, but the answer got lost
      if (!id) { const x = await adbApi(env, "POST", "/webhook/FlightByNumber/" + num + "?useCredits=true", { url: to, maxDeliveryRetries: 0 }), j = await jOf(x); code = x.status; if (x.ok && j) id = String(j.id || ""); }
    } catch (e) {}
    await change0(st, k, { id, code, at: now, tries: q.tries + 1, n: q.n || 0 });
  }
}
const change0 = (st, k, o) => lock(k, async () => st.put(k, { ...((await st.get(k)) || {}), ...o }));
const countMoved = (st, now, c) => lock("tot", async () => { await addTotal1(st, now, 0, true); const t = await st.get("tot"); t.units += c; t.munits += c; await st.put("tot", t); });   // part of the month, not of today's lookups
// AeroDataBox calls this address when a followed flight changes
async function hook(st, req, now) {
  let j = null; try { j = JSON.parse((await req.text()).slice(0, 400000)); } catch (e) {}
  if (!j || !Array.isArray(j.flights)) return false;
  if (j.balance) await setBal(st, now, j.balance, 200);
  for (const x of j.flights.slice(0, 20)) {
    const num = String((x && x.number) || "").replace(/\s/g, "").toUpperCase(), o = ((x && x.departure && x.departure.airport) || {}).iata, d = ((x && x.arrival && x.arrival.airport) || {}).iata, sch = x && x.departure && utc(x.departure.scheduledTime);
    await lock("sb:" + num, async () => { const q = await st.get("sb:" + num); if (q) await st.put("sb:" + num, { ...q, n: (q.n || 0) + 1 }); });
    let ch = [], nm = num.slice(0, 2) + " " + num.slice(2);
    if (/^[A-Z0-9]{2}\d{1,4}$/.test(num) && sch) for (const [k, r0] of await st.list({ prefix: "fl:" + num + "_" })) {
      if (!r0.f || r0.f.o !== o || r0.f.d !== d || Math.abs(sch - Date.parse(r0.f.dep)) > 6 * 3600000) continue;   // another day's flight of the same number
      await safely(() => track.main(st, num, r0.f.date, [x], now, 1));
      const now2 = await flSave(st, r0.f, [x], now, true); if (now2) ch = newsOf(r0, now2);
    }
    const u = Date.parse(String(x.lastUpdatedUtc || "").replace(" ", "T")) || 0;
    await tally(st, now, "alert", nm, ch, u ? Math.round((now - u) / 1000) : null);
  }
  return true;
}
// Once a day, free: does the main source's alert service answer for this plan, and how many alert credits are there? Nothing is bought or switched on.
async function alertPlan(env, st, now) {
  const w = (await st.get("wh")) || {}; if (!env.FLIGHT_KEY || now - (w.at || 0) < 24 * 3600000) return;
  const v = { ...w, at: now, code: 0 };
  try { const x = await tfetch(UP + "/subscriptions/balance", { headers: { "x-api-market-key": env.FLIGHT_KEY, accept: "application/json" } }), t = await x.text(); v.code = x.status; try { const j = JSON.parse(t); if (typeof j.creditsRemaining === "number") v.bal = j.creditsRemaining; } catch (e) {} } catch (e) {}
  await st.put("wh", v);
}
// ---- Weather for the airports of trips, from the official airport forecast (TAF), which is what the app treats as fact. The hourly
// model the app also shows can only ever say "possible", so nothing is pushed from it. One look per airport every 30 minutes, shared.
const ICAO4 = (c) => ({ HNL: "PHNL", OGG: "PHOG", ANC: "PANC", KOA: "PHKO", LIH: "PHLI", SJU: "TJSJ" })[c] || "K" + c;
async function runWeather(st, now, all) {
  const need = new Set();
  for (const [k, f] of all) {
    const r = await st.get(k); if (!r || !r.sD || ["x", "arr", "dv"].includes(r.s)) continue;
    if (r.s === "gnd" && r.eD - now < 30 * 3600000 && now < r.eD + 3 * 3600000) need.add(f.o);
    if (r.eA && r.eA - now < 30 * 3600000 && now < r.eA + 3600000) need.add(f.d);
  }
  const have = await st.list({ prefix: "wx:" });
  for (const [k, w] of have) if (k !== "wx:?" && !need.has(k.slice(3)) && now - (w.tried || 0) > 6 * 3600000) await st.delete(k);
  // once a day, with nothing to follow, one look to know that the source still answers this server
  const probe = (have.get("wx:?") || {}).tried || 0, list = [...need].filter((c) => now - ((have.get("wx:" + c) || {}).tried || 0) >= 30 * 60000).slice(0, 6);
  if (!need.size && now - probe > 24 * 3600000) list.push("?");
  await Promise.all(list.map(async (c) => {
    const old = have.get("wx:" + c) || {}; let v = { ...old, tried: now };
    try {
      const x = await tfetch("https://aviationweather.gov/api/data/taf?ids=" + ICAO4(c === "?" ? "EWR" : c) + "&format=json", { headers: { "User-Agent": "travel-status-relay", Accept: "application/json" } });
      v.code = x.status;
      if (x.ok) { const j = x.status === 204 ? [] : JSON.parse((await x.text()) || "[]"); v = { tried: now, at: now, code: x.status, f: c === "?" ? null : ((j[0] || {}).fcsts || []).map((q) => ({ a: q.timeFrom, b: q.timeTo, p: q.probability || (/PROB/.test(q.fcstChange || "") ? 30 : 0), t: /TEMPO/.test(q.fcstChange || "") ? 1 : 0, x: q.wxString || "", g: q.wgst || 0, w: q.wspd || 0, v: q.visib == null ? 99 : String(q.visib).includes("+") ? 99 : +q.visib })) }; }
    } catch (e) { v.code = 0; }
    await st.put("wx:" + c, v);
  }));
}
// weather that can really disturb a flight, in the hour either side of a moment. { k: kind, txt } | { k: "" } when the forecast covers it and is fine | null when it does not
function wxHazard(w, when, now) {
  if (!w || !w.f || !w.f.length || now - (w.at || 0) > 3 * 3600000) return null;
  const t = when / 1000, cov = w.f.filter((q) => q.a < t + 3600 && q.b > t - 3600);
  if (!w.f.some((q) => !q.p && !q.t && q.a <= t && t < q.b)) return null;
  const kind = (q) => (/TS/.test(q.x) ? ["ts", "Thunderstorms"] : /FZ(RA|DZ)|PL/.test(q.x) ? ["fz", "Freezing rain"] : /SN/.test(q.x) && !/^-(SH)?SN$/.test(q.x) ? ["sn", "Snow"] : /FZFG/.test(q.x) ? ["fzfg", "Freezing fog"] : /FG/.test(q.x) || q.v < 1 ? ["fg", "Fog or very low visibility"] : /\+(SH)?RA/.test(q.x) ? ["ra", "Heavy rain"] : q.g * 1.15 >= 40 ? ["wind", "Strong wind"] : null);
  const L = cov.map((q) => ({ q, k: kind(q) })).filter((x) => x.k).sort((a, b) => a.q.p + a.q.t - (b.q.p + b.q.t));
  if (!L.length) return { k: "" };
  const { q, k } = L[0], g = Math.round(Math.max(...cov.map((x) => x.g || 0)) * 1.15);
  return { k: k[0], txt: k[1] + (q.p ? ", " + q.p + "% chance" : q.t ? " at times" : "") + (g >= 30 ? ", gusts " + g + " mph" : "") };
}
// signs of trouble before the airline posts any: weather at the time you leave or land, and a plane that will reach you too late
async function earlySigns(st, r, f, s, now) {
  const out = [], nm = f.c + " " + f.n;
  if (r.sD) for (const [side, ap, at, txt] of [["wO", f.o, r.eD, "leaves"], ["wD", f.d, r.eA, "lands"]]) {
    if (!at || (side === "wO" && r.s !== "gnd") || now > at + 1800000) continue;
    const z = wxHazard(await st.get("wx:" + ap), at, now);
    if (!z) continue;
    if (z.k === (s[side] || "")) { if (s[side + "p"]) { delete s[side + "p"]; s.dirty = 1; } continue; }
    // a change has to hold for two looks half an hour apart before it is told, so a forecast that wavers does not send a stream
    const p = s[side + "p"]; if (z.k !== "ts" && (!p || p.k !== z.k)) { s[side + "p"] = { k: z.k, t: now }; s.dirty = 1; continue; }
    if (z.k !== "ts" && now - p.t < 30 * 60000) continue;
    out.push(z.k ? ["Weather at " + ap + " when " + nm + " " + txt, z.txt + ". Airport forecast"] : ["Weather at " + ap + " looks better", "Nothing in the airport forecast for when " + nm + " " + txt]);
    s[side] = z.k; delete s[side + "p"];
  }
  const I = r.inb;
  if (r.s === "gnd" && I && I.id && !I.done && I.in_e && now < r.eD) {
    const gap = Math.round((r.eD - I.in_e) / 60000), a = I.id.slice(0, 2) + " " + I.id.slice(2);
    if (I.cx) { if (s.inl !== "cx") { out.push([nm + ": inbound flight cancelled", a + (I.from ? " from " + I.from : "") + " was to bring your plane"]); s.inl = "cx"; } }
    else if (gap < 25 && !s.inl) { out.push([nm + " may leave late", "Your plane, " + a + (I.from ? " from " + I.from : "") + ", lands " + f.o + " " + hhmm(I.in_e, r.oD) + " est., " + (gap < 0 ? "after your departure time" : gap + " min before you leave")]); s.inl = 1; }
    else if (gap >= 35 && s.inl === 1) { s.inl = 0; s.dirty = 1; }   // the airline moved the departure, or the plane caught up
  }
  return out;
}
// what is new for one person on one flight. s = what this person has already been told or has seen by tapping Refresh.
function flNews(r, f, s) {
  const out = [], nm = f.c + " " + f.n;
  const sg = (d) => (d ? " (" + (d > 0 ? "+" : "\u2212") + Math.abs(d) + " min)" : " (back on schedule)");
  s.arrE = r.eA;
  if (r.s === "x") { if (!s.cancelled) out.push([nm + " cancelled", f.o + " to " + f.d]); s.cancelled = true; return out; }
  // every change of time is told: departure and arrival, from 1 minute
  const am = r.sA ? Math.round((r.eA - r.sA) / 60000) : 0, dm = Math.round((r.eD - r.sD) / 60000), arrNew = r.sA && r.eA && Math.abs(r.eA - (s.nArr || r.sA)) >= 60000;
  if (r.s !== "gnd") {
    s.depd = true; if (r.s !== "air") s.arrd = true;
    if (r.s === "air" && arrNew) { const w = Math.round(((s.nArr || r.sA) - r.sA) / 60000), b = "Arrives " + f.d + " " + r.tA + sg(am) + (r.feA === "fa" ? ", per FlightAware" : ""); out.push([nm + (am >= 10 ? " arrives late" : " arrival time changed"), b, [partHead(b, w) || "ARRIVAL - " + nm, nm + " \u00b7 " + b]]); s.nArr = r.eA; }
    if (r.s !== "dv") {
      if (r.gateD && r.gateD !== s.gateD) { if (s.seen || s.gateD) out.push([nm + (s.gateD ? " arrival gate changed" : " arrival gate"), (s.gateD ? s.gateD + " \u2192 " : "Gate ") + r.gateD + " at " + f.d]); s.gateD = r.gateD; }
      if (r.belt && r.belt !== s.belt) { out.push([nm + " baggage", "Belt " + r.belt + " at " + f.d]); s.belt = r.belt; }
    }
    s.seen = true;
    return out;
  }
  const parts = [], pD = Math.round(((s.nDep || r.sD) - r.sD) / 60000), pA = Math.round(((s.nArr || r.sA) - r.sA) / 60000), dNew = Math.abs(r.eD - (s.nDep || r.sD)) >= 60000;
  if (Math.abs(r.eD - (s.nDep || r.sD)) >= 60000) { parts.push("Departs " + f.o + " " + r.tD + sg(dm) + (r.feD === "fa" ? ", per FlightAware" : "")); s.nDep = r.eD; }
  if (arrNew) { parts.push("Arrives " + f.d + " " + r.tA + sg(am) + (r.feA === "fa" ? ", per FlightAware" : "")); s.nArr = r.eA; }
  if (parts.length) { const t = [nm + (dm >= 10 || am >= 10 ? " delayed" : " time changed"), parts.join(" \u00b7 ")], w = partHead(parts[0], dNew ? pD : pA); if (w) t.push([w, nm + " \u00b7 " + t[1]]); out.push(t); }
  if (r.gate && r.gate !== s.gate) { if (s.seen) out.push([nm + (s.gate ? " gate changed" : " gate assigned"), (s.gate ? s.gate + " \u2192 " : "Gate ") + r.gate + " at " + f.o]); s.gate = r.gate; }
  if (r.gateD) s.gateD = r.gateD;   // known before leaving: told only if it changes on the way
  s.seen = true;
  return out;
}
async function runAlerts(env, st, now) {
  const evb = MEM.get("faa:events");
  let fs = null;
  if (evb && now - evb.at < 600000) { try { fs = faaState(JSON.parse(evb.body)); } catch (e) {} }
  const people = [];
  for (const [k, u] of await st.list({ prefix: "u:" })) {
    if (u.blocked || !(u.push && u.push.length)) continue;
    const id = k.slice(2), tr = await tripOf(st, id, u);
    people.push({ id, u, watch: (tr && tr.watch) || [], flights: ((tr && tr.flights) || []).slice().sort((a, b) => (a.dep || a.date) < (b.dep || b.date) ? -1 : 1) });
  }
  const all = await runFlights(env, st, now, people);
  await followPlanes(env, st, now, people, all);
  await runWeather(st, now, all);
  await runHooks(env, st, now, all).catch((e) => st.put("hkerr", { at: now, err: String(e).slice(0, 200) }));
  const send = [];
  for (const { id, u, flights, watch } of people) await lock("a:" + id, async () => {
    const A = (await st.get("a:" + id)) || {}, was = JSON.stringify(A), msgs = [], done = [];
    for (const key of Object.keys(A)) if (!flights.some((f) => fk(f) === key)) delete A[key];
    // FAA status at the airports still ahead on this trip (free, for everyone)
    if (fs) {
      const aps = new Set();
      for (const f of flights.concat(watch)) {
        const dep = Date.parse(f.dep) || 0, arr = Date.parse(f.arr) || 0, s = A[fk(f)] || {};
        const near = dep ? now > dep - 24 * 3600000 : f.date === day(now);
        if (!near || s.cancelled) continue;
        if (f.o && !s.depd && (!dep || now < dep + 3 * 3600000)) aps.add(f.o);
        if (f.d && (arr ? now < (s.arrE || arr) + 3600000 : true)) aps.add(f.d);
      }
      const prev = u.faa || {}, next = {};
      for (const ap of aps) {
        const cur = fs[ap] ? fs[ap].key : "";
        if (cur) next[ap] = cur;
        if (cur !== (prev[ap] || "")) msgs.push(["FAA: " + ap, cur ? fs[ap].text : "Back to normal"]);
      }
      if (JSON.stringify(prev) !== JSON.stringify(next)) await change(st, id, (c) => { c.faa = next; });
    }
    // flight news: only when the owner switched it on for this person
    if (alertsOn(u, id)) {
      for (const f of flights) {
        let r = await st.get(flKey(f)); const s = A[fk(f)] || {};
        if (!r) continue;
        if (r.s === "gnd" && r.sD && now > r.sD - 3600000 && (await leftGate(st, f.c, f.n, f.date, f.o, f.d, r.sD, r.eD))) r = { ...r, s: "air" };   // left the gate: no departure news any more
        const up = r.u || r.t || 0;
        if (up > (s.rt || 0) && now - up < 30 * 60000 && r.sD && !s.cancelled && !s.arrd) { msgs.push(...flNews(r, f, s)); s.rt = up; A[fk(f)] = s; if (s.arrd) done.push([f.c + " " + f.n, r.eD]); }
        if (!s.cancelled && !s.arrd) { const w = await earlySigns(st, r, f, s, now); if (w.length) { msgs.push(...w); } if (w.length || s.dirty) { delete s.dirty; A[fk(f)] = s; } }
      }
      // connections getting tight
      for (let i = 0; i + 1 < flights.length; i++) {
        const a = flights[i], b = flights[i + 1], sa = A[fk(a)] || {}, sb = A[fk(b)] || {};
        if (a.d !== b.o || sb.depd || sa.cancelled || sb.cancelled || !sa.seen) continue;
        const arr = sa.arrE || Date.parse(a.arr) || 0, dp = sb.nDep || Date.parse(b.dep) || 0;
        if (!arr || !dp) continue;
        const m = Math.round((dp - arr) / 60000), tight = m < 45;
        if (tight && !sa.tight) msgs.push(["Tight connection at " + a.d, m < 0 ? "You would land after " + b.c + " " + b.n + " departs" : m + " min between " + a.c + " " + a.n + " and " + b.c + " " + b.n]);
        if (tight !== !!sa.tight) { sa.tight = tight; A[fk(a)] = sa; }
      }
    }
    if (JSON.stringify(A) !== was) await st.put("a:" + id, A);
    if (msgs.length || done.length) send.push((async () => { for (const m of msgs.slice(0, 6)) await tell(st, id, m[0], m[1], now, m[2]); for (const [nm, t] of done) await landed(st, id, nm, t, now); })());    // one slow phone does not hold up the others
  });
  await Promise.all(send);
}

// ---- live events from the aircraft's own signal (free community feed, no units)
const km = (a, b, c, d) => { const R = 6371, x = ((d - b) * Math.PI) / 180 * Math.cos((((a + c) / 2) * Math.PI) / 180), y = ((c - a) * Math.PI) / 180; return Math.sqrt(x * x + y * y) * R; };
const hhmm = (t, off) => { const d = new Date(t + (off || 0) * 60000); return String(d.getUTCHours()).padStart(2, "0") + ":" + String(d.getUTCMinutes()).padStart(2, "0"); };
// ---- free plane-signal feeds. One main feed and two backups, all free and keyless.
// Each has its own allowance, so: count every lookup, stop using a feed for a while when it says "too many",
// and keep the main feed under a self-imposed daily budget so it can never run dry again.
const FEEDS = [
  { id: "lol", budget: 480, url: (q) => "https://api.adsb.lol/v2/" + q },
  { id: "live", budget: 2000, url: (q) => "https://api.airplanes.live/v2/" + q },
  { id: "fi", budget: 2000, url: (q) => { const p = q.split("/"); return "https://opendata.adsb.fi/api/" + (p[0] === "reg" ? "v2/registration/" + p[1] : p[0] === "callsign" ? "v2/callsign/" + p[1] : "v3/lat/" + p[1] + "/lon/" + p[2] + "/dist/" + p[3]); } },
];
// by: who asked, per day. "trip" = a trip flight being followed, "watch" = a watched tail, "swap" = plane-swap check,
// "app:<name>" = a position lookup from that person's app. Each entry counts attempts (n) and how many the feed answered (ok).
const FEEDN = { day: "", n: {}, cool: {}, err: {}, loaded: false, min: 0, minN: 0, held: {}, by: {} };
// Guards. The main feed allows about 500 lookups a day. Every lookup has a priority, and the less important ones
// are cut off first, so a watched tail or a curious user can never use up what a departure or a landing needs:
//   1 = a trip flight around its departure or landing   (may use the day up to 480)
//   2 = ordinary position checks of a trip flight        (up to 380)
//   3 = plane-swap checks, inbound-flight lookups        (up to 280)
//   4 = watched tail numbers                             (up to 180)
// And never more than 8 lookups in one minute, whatever asks (priority 1 excepted): a loop cannot drain the day.
const SIG_TIER = { 1: 480, 2: 380, 3: 280, 4: 180 }, SIG_MIN = 8;
// ---- Free feeder. The free signal refuses this server's shared address most of the time, so a small scheduled job on
// GitHub (other addresses, its own allowance) looks up the few planes being followed and posts what it heard here.
// It proves who it is with GitHub's own signed token for this repository, so there is no secret to keep anywhere.
// Used only as a fallback for watched tails and position lookups (priority 3 and 4), never for departure/landing events.
const FED = { at: 0, ac: {}, loaded: false, n: 0, bad: 0 }, FED_MAX = 14 * 60000, GH_REPO = "eyalnpd/Travel", GH_AUD = "travel-relay";
let GH_JWKS = null, GH_JWKS_AT = 0;
const ub64 = (x) => Uint8Array.from(atob(String(x).replace(/-/g, "+").replace(/_/g, "/") + "===".slice((String(x).length + 3) % 4)), (c) => c.charCodeAt(0));
async function ghOidc(tok, now) {
  try {
    const [h, p, sg] = String(tok || "").split(".");
    if (!h || !p || !sg) return null;
    const dec = (x) => JSON.parse(new TextDecoder().decode(ub64(x))), Hd = dec(h), P = dec(p);
    if (Hd.alg !== "RS256" || P.iss !== "https://token.actions.githubusercontent.com" || P.repository !== GH_REPO || P.aud !== GH_AUD || P.ref !== "refs/heads/main" || !(P.exp * 1000 > now) || (P.event_name !== "schedule" && P.event_name !== "workflow_dispatch")) return null;
    if (!GH_JWKS || now - GH_JWKS_AT > 3600000 || !GH_JWKS.find((k) => k.kid === Hd.kid)) {
      const r = await tfetch("https://token.actions.githubusercontent.com/.well-known/jwks", { headers: { Accept: "application/json" } });
      if (!r.ok) return null;
      GH_JWKS = (await r.json()).keys || []; GH_JWKS_AT = now;
    }
    const jwk = GH_JWKS.find((k) => k.kid === Hd.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    return (await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, ub64(sg), new TextEncoder().encode(h + "." + p))) ? P : null;
  } catch (e) { return null; }
}
async function fedLoad(st) { if (FED.loaded) return; const f = await st.get("fed"); if (f && f.at > FED.at) { FED.at = f.at; FED.ac = f.ac || {}; } FED.loaded = true; }
// what the feeder heard for one tail, aged honestly (seen / seen_pos grow by the time since it was heard)
function fedHit(q, now) {
  const m = /^reg\/([A-Z0-9-]{3,8})$/.exec(q);
  if (!m || !FED.at || now - FED.at > FED_MAX || !(m[1] in FED.ac)) return null;
  const a = FED.ac[m[1]], age = Math.round((now - FED.at) / 1000);
  return { ok: true, feed: "gh", age, j: { ac: a ? [{ ...a, seen: (a.seen || 0) + age, seen_pos: (a.seen_pos != null ? a.seen_pos : a.seen || 0) + age }] : [] } };
}
// the planes worth a lookup right now: watched tails and the planes of trip flights (tail numbers only, nothing personal)
async function fedWant(st, now) {
  // planes of trip flights come first, the soonest first: the feeder looks up six at most, and a watched tail must never take a trip's place
  const out = new Set(), lv = [];
  for (const [, r] of await st.list({ prefix: "lv:" })) if (r.reg && now > r.dep - 6 * 3600000 && now < (r.arr || r.dep) + 2 * 3600000) lv.push(r);
  lv.sort((a, b) => a.dep - b.dep).forEach((r) => out.add(r.reg));
  for (const [, r] of await st.list({ prefix: "tl:" })) if (Object.keys(r.subs || {}).length && now < (r.exp || 0) && !r.done) out.add(r.reg);
  return [...out].filter((t) => /^[A-Z0-9-]{3,8}$/.test(t)).slice(0, 6);
}
// GitHub's own timer runs the feeder late or not at all, so the relay starts it: at most every 5 minutes, and only while a
// plane is being followed and the feeder has not reported for 4 minutes. Needs the GH_TOKEN secret (set by the owner in
// Cloudflare; allowed to run workflows in this one repository). A refused token is retried only once an hour.
// starts one of this repository's own jobs; the answer is the status code (204 = started)
const ghStart = async (env, file) => { if (!env.GH_TOKEN) return 0; try { return (await tfetch("https://api.github.com/repos/" + GH_REPO + "/actions/workflows/" + file + "/dispatches", { method: "POST", headers: { Authorization: "Bearer " + env.GH_TOKEN, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "travel-status-relay", "content-type": "application/json" }, body: JSON.stringify({ ref: "main" }) })).status; } catch (e) { return 0; } };
async function fedKick(st, env, now) {
  if (!env.GH_TOKEN) return "no token";
  // close to a landing or a takeoff the 5-minute pace is too slow (a landing showed up 4 minutes late): every 2 minutes while a
  // followed plane is in the air within 150 km of either airport of its flight, or moving on the ground
  let fast = false;
  try { for (const [, rec] of await st.list({ prefix: "lv:" })) { const L = rec.last; if (!L || now - (L.t || 0) > 15 * 60000) continue; if (L.g ? (L.gs || 0) > 4 : (L.lat != null && ((rec.O && km(L.lat, L.lon, rec.O.lat, rec.O.lon) < 150) || (rec.D && km(L.lat, L.lon, rec.D.lat, rec.D.lon) < 150)))) { fast = true; break; } } } catch (e) {}
  if (now - (FED.at || 0) < (fast ? 1.5 : 4) * 60000) return "fresh";
  const k = (await st.get("fedkick")) || {};
  if (now - (k.at || 0) < (k.s === 401 || k.s === 403 || k.s === 404 ? 60 : fast ? 2 : 5) * 60000) return "wait";
  if (!(await fedWant(st, now)).length) return "idle";
  let s = 0;
  try {
    s = await ghStart(env, "signal.yml");
  } catch (e) { s = 0; }
  await st.put("fedkick", { at: now, s, n: (k.day === day(now) ? k.n || 0 : 0) + 1, day: day(now) });
  return "kick " + s;
}
async function sigFetch(q, prio, who) {
  prio = prio || 2; who = String(who || "other").slice(0, 40);
  // "today" is the owner's calendar day (US Eastern), the same day the unit counts use, not the UTC day
  const now = Date.now(), dk = day(now);
  if (FEEDN.day !== dk) { FEEDN.day = dk; FEEDN.n = {}; FEEDN.cool = {}; FEEDN.err = {}; FEEDN.held = {}; FEEDN.by = {}; }
  const mn = Math.floor(now / 60000);
  if (FEEDN.min !== mn) { FEEDN.min = mn; FEEDN.minN = 0; }
  if (prio > 1 && FEEDN.minN >= SIG_MIN) { FEEDN.held.burst = (FEEDN.held.burst || 0) + 1; return { ok: false, status: -1 }; }
  let last = 0, held = false, tried = false;
  for (const f of FEEDS) {
    if ((FEEDN.cool[f.id] || 0) > now) continue;
    if ((FEEDN.n[f.id] || 0) >= (f.id === "lol" ? SIG_TIER[prio] || 380 : f.budget)) { if (f.id === "lol") held = true; continue; }
    tried = true; FEEDN.minN++;
    FEEDN.n[f.id] = (FEEDN.n[f.id] || 0) + 1;
    const bw = FEEDN.by[who] || (FEEDN.by[who] = { n: 0, ok: 0 }); bw.n++;
    try {
      const r = await tfetch(f.url(q), { headers: { "User-Agent": "travel-status-relay", Accept: "application/json" } });
      if (!r.ok) { last = r.status; FEEDN.err[f.id] = { s: r.status, at: now }; FEEDN.cool[f.id] = now + (r.status === 429 ? 30 : r.status === 403 || r.status === 401 ? 360 : 10) * 60000; continue; }
      const j = await r.json(); bw.ok++;
      return { ok: true, feed: f.id, j: { ac: j.ac || j.aircraft || [] } };
    } catch (e) { last = last || 0; FEEDN.err[f.id] = { s: 0, at: now }; FEEDN.cool[f.id] = now + 5 * 60000; }
  }
  { const fh = fedHit(q, now); if (fh) { FED.n++; return fh; } }   // the feeds said no: use what the free feeder heard, if recent (trip flights too, not only watched tails)
  if (held && !tried) { FEEDN.held["p" + prio] = (FEEDN.held["p" + prio] || 0) + 1; return { ok: false, status: -1 }; }   // our own budget said no: not a refusal by the feed
  return { ok: false, status: last || 429 };
}
async function planeNow(reg, prio, who) {
  try {
    const r = await sigFetch("reg/" + encodeURIComponent(reg), prio, who);
    if (!r.ok) return { err: r.status };
    const j = r.j, a = (j.ac || [])[0];
    if (!a) return null;
    const cs = String(a.flight || "").trim().toUpperCase();
    if (a.lat == null || a.lon == null) {
      // heard, but without a position (common on the ramp): usable only as "on the ground, moving or not"
      if ((a.seen || 0) > (r.feed === "gh" ? 45 + r.age : 45) || a.gs == null || a.gs > 60 || (a.alt_baro != null && a.alt_baro !== "ground")) return null;
      return { at: Date.now() - Math.round((a.seen || 0) * 1000), g: true, gs: Math.round(a.gs || 0), alt: 0, lat: null, lon: null, vr: 0, cs, noPos: true };
    }
    if ((a.seen_pos != null ? a.seen_pos : a.seen || 0) > (r.feed === "gh" ? 75 + r.age : 75)) return null;
    return { at: Date.now() - Math.round((a.seen_pos != null ? a.seen_pos : a.seen || 0) * 1000), cs, g: a.alt_baro === "ground", gs: Math.round(a.gs || 0), alt: a.alt_baro === "ground" ? 0 : Math.round(a.alt_baro || a.alt_geom || 0), lat: a.lat, lon: a.lon, vr: a.baro_rate || a.geom_rate || 0 };
  } catch (e) { return { err: 0 }; }
}
// one observation -> events. Returns the list of new event names.
// When a plane will land, worked out from its place and speed. Only while it is high and level: in the climb and in the approach the speed
// says nothing about the rest of the way (UA 1611, 2026-12-31: 300 ft after takeoff at 197 mph read as "1 h 5 min behind").
export const landEst = (s, at, t) => {
  if (!s || s.g || s.lat == null || !at || at.lat == null || !(s.gs >= 250)) return 0;
  if (!(s.vr == null ? s.alt >= 28000 : s.alt >= 18000 && Math.abs(s.vr) <= 600)) return 0;
  return Math.round(t + ((km(s.lat, s.lon, at.lat, at.lon) / (s.gs * 1.852)) * 60 + 6) * 60000);
};
function liveStep(rec, s, now) {
  const ev = rec.ev, q = rec.st, fresh = [];
  const set = (k, v) => { if (!ev[k]) { ev[k] = v; fresh.push(k); } };
  if (s.noPos) {
    // no position in the message: a plane on the ground is still at the airport where it was last placed
    const b = rec.last;
    if (!b || b.lat == null) return fresh;
    const at = km(b.lat, b.lon, rec.O.lat, rec.O.lon) < 25 ? rec.O : km(b.lat, b.lon, rec.D.lat, rec.D.lon) < 25 ? rec.D : null;
    if (!at || (!b.g && now - b.t > 20 * 60000)) return fresh;
    s = { ...s, lat: at.lat, lon: at.lon };
  }
  const csHit = (() => { const m = /^([A-Z]{3})0*(\d{1,4})$/.exec(rec.cs || ""); return !!(m && s.cs && new RegExp("^" + m[1] + "0*" + m[2] + "[A-Z]?$").test(s.cs)); })();
  const dO = km(s.lat, s.lon, rec.O.lat, rec.O.lon), dD = km(s.lat, s.lon, rec.D.lat, rec.D.lon);
  const nearO = dO < 6, nearD = dD < 6, late = now > rec.dep - 60 * 60000;
  if (s.g) {
    if (q.air === true) {
      if (nearD && ev.off) set("land", now);
      else if (nearO && !ev.off && !ev.push) set("in_land", now);
      else if (ev.off && !nearD && !nearO) { if (!ev.div) { ev.div = { t: now, lat: s.lat, lon: s.lon }; fresh.push("div"); } }
    }
    if (s.gs < 2) {
      if (q.still && q.at && !s.noPos && km(s.lat, s.lon, q.at[0], q.at[1]) > 0.1) q.still = 0;   // it stood somewhere else before: it has moved since
      if (!q.still || !q.at) q.at = s.noPos ? null : [s.lat, s.lon];
      if (q.still && now - q.still >= 50000) {
        if (nearD && (ev.off || ev.land)) set("gate", q.still);
        else if (nearO && !ev.push && !ev.off) { if (!ev.in_park) { ev.in_park = q.still; ev.in_park_seen = !!(ev.in_land || q.sawMoveO); } }
      }
      q.still = q.still || now; q.move = 0;
    } else if (s.gs >= 3) {
      if (nearO && !ev.off && !ev.push) {
        if (ev.in_park && now > rec.dep - 45 * 60000) { if (q.move && now - q.move >= 50000) set("push", q.move); }
        else q.sawMoveO = true;
      }
      q.move = q.move || now; q.still = 0;
    }
    q.air = false;
  } else {
    if (q.air === false) {
      if (dO < 15 && late && !ev.off) set("off", now);
      else if (!ev.in_land && !ev.off && dO > 30) set("in_off", now);
    } else if (!ev.off && late && dO < 30 && s.alt < 7000 && s.vr > 300 && (q.air === undefined || now > rec.dep - 20 * 60000)) set("off", now);
    else if (!ev.off && csHit && now > rec.dep - 20 * 60000 && dO > 15) {
      // first heard already on its way, flying under this flight's own callsign: the takeoff was missed, so work it back from the distance
      set("off", Math.max(rec.dep - 20 * 60000, Math.round(now - (dO / (Math.max(s.gs, 250) * 1.852 * 0.8)) * 3600000 - 60000))); ev.offEst = true;
    }
    q.air = true; q.still = 0; q.move = 0;
  }
  rec.last = { t: now, g: s.g, gs: s.gs, alt: s.alt, lat: s.lat, lon: s.lon, vr: s.vr || 0, ...(s.cs ? { cs: s.cs } : {}) };
  // counted from the moment the plane was heard, and kept through the descent, when a new one cannot be made
  if (ev.off && !ev.land) { const e = landEst(rec.last, rec.D, now); if (e) rec.est = { e, at: now }; }
  return fresh;
}
async function livePoll(st, rec, now, prio) {
  const s = await planeNow(rec.reg, prio, "trip");
  rec.polled = now; if (rec.reg in FED.ac) rec.fedAt = FED.at;
  if (!s || s.err !== undefined) { rec.miss = (rec.miss || 0) + 1; if (s && s.err !== undefined) { rec.feedErr = s.err; if (s.err === 429) { await st.put("feedpause", now + 10 * 60000); const fb = await st.get("feedbad"); await st.put("feedbad", { since: fb && fb.since ? fb.since : now, last: now }); } } return []; }
  if (rec.feedErr !== undefined) await st.delete("feedbad");
  rec.miss = 0; delete rec.feedErr;
  // The same reading comes back every minute until the feeder hears the plane again. It is one observation, not several: only a
  // newer one may confirm anything, and everything it tells is dated when the plane was heard, not when we looked.
  const at = Math.min(now, s.at || now);
  if (rec.obs && at < rec.obs + 5000) return [];
  rec.obs = at;
  return liveStep(rec, s, at);
}
// when the relay watches a registered plane: from 2 h before departure if its inbound flight is already in, otherwise from 5 h
const liveDue = (rec, now) => {
  const parked = rec.ev.in_park || (rec.ev.in_land && now - rec.ev.in_land > 20 * 60000);
  if (now < rec.dep - (rec.fromH === 2 || parked ? 2 : 5) * 3600000) return false;
  // The flight is over when it reaches the gate. Tracking ends there: 2 minutes after the gate, or 25 minutes after landing if
  // the gate was never seen. Nothing is looked up for a finished flight.
  if (rec.ev.gate && now > rec.ev.gate + 2 * 60000) return false;
  if (rec.ev.land && now > rec.ev.land + 25 * 60000) return false;
  if (!rec.ev.off && rec.arr && now > rec.arr + 90 * 60000) return false;   // never seen leaving and the scheduled arrival is long past
  if (rec.ev.div && now > rec.ev.div.t + 30 * 60000) return false;
  return true;
};
// Near departure the aircraft that will really fly the flight broadcasts the flight's callsign.
// If that is a different tail than the one we follow, the airline swapped planes: follow the new one and tell people.
// Airlines often fly a flight under its number plus a letter ("UAL453T"), so an exact callsign lookup misses it.
// Ask for the exact callsign first, then look at the traffic around the given airports and match number + optional letter.
async function findCs(cs, pts, prio, who) {
  const m = /^([A-Z]{3})0*(\d{1,4})$/.exec(cs || "");
  if (!m) return [];
  const re = new RegExp("^" + m[1] + "0*" + m[2] + "[A-Z]?$"), H = { headers: { "User-Agent": "travel-status-relay", Accept: "application/json" } };
  const pick = (j) => (j.ac || []).filter((a) => a && a.r && a.lat != null && a.lon != null && re.test(String(a.flight || "").trim()));
  const urls = ["callsign/" + cs].concat((pts || []).filter((q) => q && q[0] != null && q[1] != null).map((q) => "point/" + q[0] + "/" + q[1] + "/" + q[2]));
  for (const u of urls) {
    try { const r = await sigFetch(u, prio || 3, who); if (!r.ok) continue; const got = pick(r.j); if (got.length) return got; } catch (e) {}
  }
  return [];
}
async function liveSwap(st, k, rec, now) {
  if (!rec.cs || rec.csOk || rec.ev.off || now < rec.dep - 60 * 60000 || now > rec.dep + 30 * 60000) return null;
  if (rec.csAt && now - rec.csAt < 5 * 60000) return null;
  rec.csAt = now;
  const list = (await findCs(rec.cs, [[rec.O.lat, rec.O.lon, 25]], 0, "trip")).filter((a) => km(a.lat, a.lon, rec.O.lat, rec.O.lon) < 40);
  if (!list.length) return null;
  const nr = String(list[0].r).toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 8);
  if (nr === rec.reg) { rec.csOk = true; return null; }
  if (nr.length < 3) return null;
  const k2 = "lv:" + nr + ":" + rec.O.c + rec.D.c;
  const rec2 = { ...rec, reg: nr, ev: {}, st: {}, last: null, was: rec.reg, csOk: true, miss: 0, obs: 0, fedAt: 0 };
  await st.put(k2, rec2); await st.delete(k);
  await st.put("lvs:" + k.slice(3), { reg: nr, was: rec.reg, dep: rec.dep, at: now, exp: rec.exp });
  for (const uid of Object.keys(rec.subs || {})) {
    await tell(st, uid, rec.nm + ": plane swap", "Now " + nr + ", was " + rec.reg + ". The app is following the new plane.", now);
  }
  return k2;
}
// The inbound flight is known but its tail number is not: once that flight is under way, ask the feed which aircraft
// is broadcasting its callsign, then start following that aircraft for the trip flight.
async function runTails(st, now) {
  const all = await st.list({ prefix: "tw:" });
  let n = 0;
  for (const [k, w] of all) {
    if (now > w.dep) { await st.delete(k); continue; }
    if ((now < w.idep - 20 * 60000 && now < w.dep - 90 * 60000) || (w.at && now - w.at < 3 * 60000)) continue;
    if (n++ >= 10) break;
    w.at = now;
    let reg = "";
    {
      const near = (a, la, lo, d) => la != null && km(a.lat, a.lon, la, lo) < d;
      const a = (await findCs(w.ics, [[w.ilat, w.ilon, 60], [w.O.lat, w.O.lon, 150]], 0, "swap")).find((a) => a.alt_baro !== "ground" || w.ilat == null || near(a, w.ilat, w.ilon, 40) || near(a, w.O.lat, w.O.lon, 12));
      if (a) reg = String(a.r).toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 8);
      if (!reg && w.cs && now > w.dep - 90 * 60000) {
        const b = (await findCs(w.cs, [[w.O.lat, w.O.lon, 25]], 0, "swap")).find((a) => near(a, w.O.lat, w.O.lon, 40));
        if (b) reg = String(b.r).toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 8);
      }
    }
    if (reg.length < 3) { await st.put(k, w); continue; }
    const lk = "lv:" + reg + ":" + w.O.c + w.D.c;
    let rec = await st.get(lk);
    if (!rec || Math.abs(rec.dep - w.dep) > 6 * 3600000) rec = { reg, O: w.O, D: w.D, dep: w.dep, arr: w.arr, nm: w.nm, subs: {}, ev: {}, st: {}, last: null };
    Object.assign(rec.subs, w.subs); rec.fromH = 5; if (w.cs) rec.cs = w.cs; rec.exp = Math.max(rec.arr, now) + 4 * 3600000;
    await st.put(lk, rec);
    await st.put("twr:" + k.slice(3), { reg, at: now, dep: w.dep });
    await st.delete(k);
  }
}
// ---- tail numbers people watch (free signal only). Checked every 5 min while flying, every 10 min otherwise,
// because the feed has a daily limit. A watch ends by itself after 7 days unless the app renews it.
// Is this person's trip still going? It is until the last trip flight is over: at its gate (or 25 min after landing), or, when
// the plane was never followed, 60 minutes after its listed arrival. No trip flights = no trip.
async function tripOn(st, id, now, lvAll) {
  const tr = (await st.get("t:" + id)) || {}, fl = tr.flights || [];
  if (!fl.length) return false;
  let end = 0;
  for (const f of fl) { const a = Date.parse(f.arr || "") || (Date.parse(f.dep || "") ? Date.parse(f.dep) + 6 * 3600000 : 0) || (Date.parse(f.date + "T23:59:59Z") + 12 * 3600000) || 0; if (a > end) end = a; }
  let lastLv = null;
  for (const [, r] of lvAll) if ((r.subs || {})[id] && (!lastLv || r.dep > lastLv.dep)) lastLv = r;
  if (lastLv && Math.abs((lastLv.arr || lastLv.dep) - end) < 8 * 3600000) {
    if (lastLv.ev && lastLv.ev.gate) return now < lastLv.ev.gate + 2 * 60000;
    if (lastLv.ev && lastLv.ev.land) return now < lastLv.ev.land + 25 * 60000;
  }
  return now < end + 60 * 60000;
}
async function runWatch(st, now) {
  const all = await st.list({ prefix: "tl:" }), lvAll = await st.list({ prefix: "lv:" });
  let n = 0;
  for (const [k, r] of all) {
    if (!Object.keys(r.subs || {}).length || now > (r.exp || 0)) { await st.delete(k); continue; }
    // A watch ends when its flight ends: once the plane has landed, or after 6 hours with no signal at all. An ended watch keeps
    // its last state for the card but is never looked up again (add it again to follow the next flight).
    if (r.done) { if (!r.hd) { r.hd = 1; await st.put(k, r); await safely(() => track.planeEnd(st, r)); } continue; }
    if (!r.t0) r.t0 = now;
    // While a watcher's trip is going, the watch belongs to the trip: it stays through landings and silence, and ends when the
    // trip ends. With no trip, it ends when the plane lands, or after 6 hours with no signal at all.
    let trip = false;
    for (const uid of Object.keys(r.subs)) if (await tripOn(st, uid, now, lvAll)) { trip = true; break; }
    if (trip) r.trip = 1;
    else if (r.trip) { r.done = now; r.why = "trip"; await st.put(k, r); continue; }
    else if (now - Math.max(r.t0, (r.last && r.last.t) || 0) > 6 * 3600000 && r.air !== true) { r.done = now; r.why = "silent"; await st.put(k, r); continue; }
    if (r.at && now - r.at < (r.air ? 5 : 10) * 60000 - 20000) continue;
    if (n++ >= 6) break;
    r.at = now;
    const s = await planeNow(r.reg, 4, "watch"), heard = s && s.err === undefined;
    let msg = null;
    if (heard) {
      const up = !s.g && s.alt > 300 && s.gs > 50;
      if (up && r.air === false) msg = [r.reg + " is in the air", (s.alt || 0).toLocaleString("en-US") + " ft, " + Math.round(s.gs * 1.15) + " mph"];
      else if (!up && s.g && r.air === true) { msg = [r.reg + " landed", "On the ground now"]; if (!trip) { r.done = now; r.why = "landed"; } }
      if (r.air === undefined || up || s.g) r.air = up;
      r.last = { t: Math.min(now, s.at || now), g: s.g, alt: s.alt, gs: s.gs, lat: s.lat, lon: s.lon }; r.miss = 0;
    } else if (s === null) {
      r.miss = (r.miss || 0) + 1;
      // was flying, now silent twice in a row after being low: most likely landed out of coverage
      if (r.air === true && r.miss >= 2) { if (r.last && r.last.alt < 4000) { msg = [r.reg + " is no longer heard", "Last heard low, at " + (r.last.alt || 0).toLocaleString("en-US") + " ft. It has probably landed."]; if (!trip) { r.done = now; r.why = "landed"; } } r.air = false; }
      else if (r.air === undefined) r.air = false;
    }
    await st.put(k, r);
    if (msg) for (const uid of Object.keys(r.subs)) {
      await tell(st, uid, msg[0], msg[1], now);
    }
  }
}
const FASTK = new Set();
let LIVE_AT = 0;
async function runLive(st, now) {
  if (now - LIVE_AT < 2 * 60000) return;      // the minute timer and an arriving feeder reading never work on the planes at the same time
  LIVE_AT = now;
  try { await runLiveNow(st, now); } finally { LIVE_AT = 0; }
}
async function runLiveNow(st, now) {
  // the free feed allows a fixed number of lookups a day: when it says "too many", stop asking for ten minutes
  if (((await st.get("feedpause")) || 0) > now) return;
  try { await runWatch(st, now); } catch (e) {}
  try { await runTails(st, now); } catch (e) {}
  const all = await st.list({ prefix: "lv:" });
  // one record per flight: an older tail number for the same flight is dropped once a newer one is registered
  const best = {};
  for (const [, r] of all) { const g = r.nm + ":" + r.O.c + r.D.c + ":" + Math.round(r.dep / 21600000); if (!best[g] || (r.regAt || 0) > (best[g].regAt || 0)) best[g] = r; }
  let n = 0;
  for (const [k, rec] of all) {
    if (now > rec.exp) { await st.delete(k); continue; }
    { const b = best[rec.nm + ":" + rec.O.c + rec.D.c + ":" + Math.round(rec.dep / 21600000)]; if (b && b !== rec && (b.regAt || 0) - (rec.regAt || 0) > 15 * 60000) { await st.delete(k); continue; } }
    if (!liveDue(rec, now)) continue;
    {
      const L = rec.last, fast = (now > rec.dep - 10 * 60000 && now < rec.dep + 45 * 60000 && !rec.ev.off) || (rec.ev.off && !rec.ev.land && !rec.ev.div && L && !L.g && km(L.lat, L.lon, rec.D.lat, rec.D.lon) < 250) || (rec.ev.land && !rec.ev.gate) || (rec.ev.in_land && !rec.ev.in_park) || (!rec.ev.off && L && !L.g && km(L.lat, L.lon, rec.O.lat, rec.O.lon) < 80);
      const slow = rec.ev.off && !rec.ev.land && !rec.ev.div ? 600000 : 170000;
      const news = FED.at > (rec.fedAt || 0) && rec.reg in FED.ac && now - FED.at < FED_MAX;   // the feeder has just heard this plane: use it now
      if (!fast && !news && rec.polled && now - rec.polled < slow) continue;
      if (fast) FASTK.add(k); else FASTK.delete(k);
    }
    if (n++ >= 15) break;
    try { if (await liveSwap(st, k, rec, now)) continue; } catch (e) {}
    let fresh = await livePoll(st, rec, now, FASTK.has(k) ? 1 : 2);
    if (fresh.length) await safely(() => track.plane(st, rec, fresh, now));
    { const cur = await st.get(k); if (cur && cur.ev) { fresh = fresh.filter((e) => !cur.ev[e]); rec.ev = { ...rec.ev, ...cur.ev }; } }   // already told by the second source
    if (fresh.length) await st.put(k, rec);
    for (const e of fresh) {
      const msg = e === "push" ? [rec.nm + " pushed back", "Left the gate at " + rec.O.c + ", " + hhmm(rec.ev.push, rec.O.off)]
        : e === "off" ? [rec.nm + " took off", hhmm(rec.ev.off, rec.O.off) + " from " + rec.O.c]
        : e === "land" ? [rec.nm + " landed", "At " + rec.D.c + ", " + hhmm(rec.ev.land, rec.D.off)]
        : e === "div" ? [rec.nm + " diverted", "Landed somewhere other than " + rec.D.c + ". Open the app for details."] : null;
      if (!msg) continue;
      for (const uid of Object.keys(rec.subs || {})) {
        await tell(st, uid, msg[0], msg[1], now);
        if (e === "land") await landed(st, uid, rec.nm, rec.ev.off, now);
      }
    }
    { const cur = await st.get(k); if (cur && cur.ev) rec.ev = { ...cur.ev, ...rec.ev }; }
    await st.put(k, rec);
  }
}

const SIG = new Map(), SIG_USER = 40;   // inbound-flight lookups one person may cause per day
// ---- FlightAware (second source). Hard rule: never spend past the free monthly allowance.
// The limit sits below $5 on purpose. Spend is read from FlightAware's own usage figure, and every call made since
// that reading is counted at a deliberately high price, so the estimate can only be too cautious.
const FA_URL = "https://aeroapi.flightaware.com/aeroapi", FA_LIMIT = 4.5, FA_CALL = 0.02, FA_DAY = 30, FA_MIN = 5;   // never more than 30 calls a day or 5 a minute, whatever asks
const faMonth = (now) => new Date(now).toISOString().slice(0, 7);
async function faBudget(st, env, now) {
  let b = (await st.get("fa")) || {};
  if (b.month !== faMonth(now)) b = { month: faMonth(now), real: null, since: 0, calls: 0, chkAt: 0 };
  if (!b.chkAt || now - b.chkAt > 10 * 60000) {
    try {
      const r = await tfetch(FA_URL + "/account/usage?start=" + b.month + "-01T00:00:00Z", { headers: { "x-apikey": env.FA_KEY, accept: "application/json" } });
      if (r.ok) { const j = await r.json(); if (typeof j.total_cost === "number") { b.real = j.total_cost; b.since = 0; } }
      b.usageStatus = r.status;
    } catch (e) { b.usageStatus = 0; }
    b.chkAt = now;
  }
  // FlightAware's figure can lag, so never count less than 1 cent for every call this relay has made this month
  b.spent = Math.round(Math.max((b.real == null ? 0 : b.real) + (b.real == null ? b.calls : b.since) * FA_CALL, (b.calls || 0) * 0.01) * 1000) / 1000;
  return b;
}
async function faGet(st, env, now, path, fk0) {
  const b = await faBudget(st, env, now);
  if (b.spent + FA_CALL > FA_LIMIT) { await st.put("fa", b); return { stop: true, b }; }
  { const d = day(now), mn = Math.floor(now / 60000);
    if (b.day !== d) { b.day = d; b.dcalls = 0; }
    if (b.min !== mn) { b.min = mn; b.mcalls = 0; }
    if ((b.dcalls || 0) >= FA_DAY || (b.mcalls || 0) >= FA_MIN) { b.held = (b.held || 0) + 1; await st.put("fa", b); return { stop: true, b }; }
    b.dcalls = (b.dcalls || 0) + 1; b.mcalls = (b.mcalls || 0) + 1; }
  b.calls = (b.calls || 0) + 1; b.since = (b.since || 0) + 1; b.spent = Math.round((b.spent + FA_CALL) * 1000) / 1000;
  await st.put("fa", b);
  if (fk0) await safely(() => track.cost(st, fk0.split("_")[0], fk0.split("_")[1], 0, 1));
  try {
    const r = await tfetch(FA_URL + path, { headers: { "x-apikey": env.FA_KEY, accept: "application/json" } });
    if (!r.ok) return { err: r.status, b };
    return { j: await r.json(), b };
  } catch (e) { return { err: 0, b }; }
}
const faPub = (b) => ({ today: b.day === day(Date.now()) ? b.dcalls || 0 : 0, dayLimit: FA_DAY, held: b.held || 0, month: b.month, spent: b.spent || 0, limit: FA_LIMIT, calls: b.calls || 0, billed: b.real, usageCheck: b.usageStatus == null ? null : b.usageStatus });
const FAMEM = new Map();
// minutes a time zone is ahead of UTC at a given moment (the app shows every time on the airport's own clock)
const tzOff = (iso, tz) => {
  try {
    const d = new Date(iso);
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(d).map((x) => [x.type, x.value]));
    return Math.round((Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(d.getTime() / 60000) * 60000) / 60000);
  } catch (e) { return null; }
};
// one of the plane's earlier flights, in the shape the app's "Plane is N flights away" list uses
const faHop = (g) => {
  const o = g.origin || {}, d = g.destination || {}, out_s = g.scheduled_out || g.scheduled_off || null, in_s = g.scheduled_in || g.scheduled_on || null;
  let date = ""; try { date = new Date(out_s).toLocaleDateString("en-CA", { timeZone: o.timezone || "UTC" }); } catch (e) {}
  return { ident: g.ident_iata || g.ident || "", from: o.code_iata || "", to: d.code_iata || "", out_s, out_e: g.actual_out || g.actual_off ? null : g.estimated_out || null, out_a: g.actual_out || g.actual_off || null,
    in_s, in_e: g.estimated_in || g.estimated_on || null, in_a: g.actual_in || null, cancelled: !!g.cancelled, reg: g.registration || "", date,
    oo: out_s && o.timezone ? tzOff(out_s, o.timezone) : null, od: in_s && d.timezone ? tzOff(in_s, d.timezone) : null, fa: 1 };
};
// one flight as FlightAware sees it (1 call, 2 when an inbound flight has to be named). Returns { v } | { stop } | { err }.
async function faFlight(st, env, now, ident, date, from, prevInb) {
  const al = Object.keys(ICAO3).find((q) => ICAO3[q] === ident.slice(0, 3)), fk0 = al ? al + ident.slice(3) + "_" + date : "";
  const a = await faGet(st, env, now, "/flights/" + ident + "?max_pages=1", fk0);
  if (a.stop) return { stop: true, b: a.b };
  if (!a.j) return { err: a.err, b: a.b };
  const loc = (t, tz) => { try { return new Date(t).toLocaleDateString("en-CA", { timeZone: tz || "UTC" }); } catch (e) { return String(t).slice(0, 10); } };
  const list = (a.j.flights || []).filter((f) => f.scheduled_out || f.scheduled_off);
  const on = (f) => loc(f.scheduled_out || f.scheduled_off, (f.origin || {}).timezone) === date;
  const f = list.find((f) => on(f) && (!from || (f.origin || {}).code_iata === from)) || list.find(on);
  if (!f) return { v: { ok: true, found: false }, b: a.b };
  const v = { ok: true, found: true, flight: { ident: f.ident_iata || f.ident, status: f.status || "", o: (f.origin || {}).code_iata || "", d: (f.destination || {}).code_iata || "", otz: (f.origin || {}).timezone || "", dtz: (f.destination || {}).timezone || "",
    out_s: f.scheduled_out || null, out_e: f.estimated_out || null, out_a: f.actual_out || null, off_e: f.estimated_off || null, off_a: f.actual_off || null, on_e: f.estimated_on || null, on_a: f.actual_on || null, in_s: f.scheduled_in || null, in_e: f.estimated_in || null, in_a: f.actual_in || null,
    gate_o: f.gate_origin || "", gate_d: f.gate_destination || "", term_o: f.terminal_origin || "", term_d: f.terminal_destination || "", bag: f.baggage_claim || "", reg: f.registration || "", type: f.aircraft_type || "", cancelled: !!f.cancelled, diverted: !!f.diverted, inbound: null, inbId: f.inbound_fa_flight_id || "", fid: f.fa_flight_id || "" } };
  if (f.inbound_fa_flight_id) {
    if (prevInb && prevInb.id === f.inbound_fa_flight_id && prevInb.ident) v.flight.inbound = prevInb;
    else {
      const i2 = await faGet(st, env, now, "/flights/" + encodeURIComponent(f.inbound_fa_flight_id) + "?max_pages=1", fk0);
      const g = i2.j && (i2.j.flights || [])[0];
      v.flight.inbound = g ? { id: f.inbound_fa_flight_id, ident: g.ident_iata || g.ident, o: (g.origin || {}).code_iata || "", reg: g.registration || "", in_e: g.estimated_in || g.scheduled_in || null, in_a: g.actual_in || null, status: g.status || "", hop: faHop(g), nx: g.inbound_fa_flight_id || "" } : { ident: "", note: i2.stop ? "allowance reached" : "not returned" };
    }
  }
  return { v, b: a.b };
}
// ---- Stand-in for the main flight data source, used only while that source refuses us ("too many requests").
// It answers a trip flight's lookup from the second source, in the main source's own shape, so the app needs no change.
// Lean on purpose: it reuses what the relay already holds, asks again only when that is too old for how close the
// flight is, never more than SI_FLIGHT times per flight, and stops for the month once SI_MONTH has been counted.
const SI_FLIGHT = 14, SI_MONTH = 3.0;
const siT = (iso, tz) => {
  if (!iso) return undefined;
  const d = new Date(iso); if (isNaN(d)) return undefined;
  const utc = d.toISOString().slice(0, 16).replace("T", " ") + "Z";
  let local = utc.slice(0, 16) + "+00:00";
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz || "UTC", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(d).map((x) => [x.type, x.value]));
    const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute), off = Math.round((asUtc - Math.floor(d.getTime() / 60000) * 60000) / 60000), s = off < 0 ? "-" : "+", a = Math.abs(off);
    local = p.year + "-" + p.month + "-" + p.day + " " + p.hour + ":" + p.minute + s + String(Math.floor(a / 60)).padStart(2, "0") + ":" + String(a % 60).padStart(2, "0");
  } catch (e) {}
  return { utc, local };
};
// the second source names aircraft by short type code; the app shows the plain name, as the main source gives it
const AC_NAME = { B737: "Boeing 737-700", B738: "Boeing 737-800", B739: "Boeing 737-900", B37M: "Boeing 737 MAX 7", B38M: "Boeing 737 MAX 8", B39M: "Boeing 737 MAX 9", B3XM: "Boeing 737 MAX 10", B752: "Boeing 757-200", B753: "Boeing 757-300", B762: "Boeing 767-200", B763: "Boeing 767-300", B764: "Boeing 767-400", B772: "Boeing 777-200", B77L: "Boeing 777-200LR", B773: "Boeing 777-300", B77W: "Boeing 777-300ER", B788: "Boeing 787-8", B789: "Boeing 787-9", B78X: "Boeing 787-10", B712: "Boeing 717-200",
  A319: "Airbus A319", A320: "Airbus A320", A321: "Airbus A321", A19N: "Airbus A319neo", A20N: "Airbus A320neo", A21N: "Airbus A321neo", A332: "Airbus A330-200", A333: "Airbus A330-300", A339: "Airbus A330-900", A359: "Airbus A350-900", A35K: "Airbus A350-1000", BCS1: "Airbus A220-100", BCS3: "Airbus A220-300",
  E170: "Embraer 170", E75L: "Embraer 175", E75S: "Embraer 175", E190: "Embraer 190", E195: "Embraer 195", E290: "Embraer E190-E2", E295: "Embraer E195-E2", E145: "Embraer 145", CRJ2: "Bombardier CRJ200", CRJ7: "Bombardier CRJ700", CRJ9: "Bombardier CRJ900", DH8D: "De Havilland Dash 8-400", AT72: "ATR 72", AT76: "ATR 72-600" };
function siShape(f, al, num) {
  const status = f.cancelled ? "Canceled" : f.diverted ? "Diverted" : f.in_a ? "Arrived" : f.on_a ? "Approaching" : f.off_a ? "EnRoute" : f.out_a ? "Departed" : "Expected";
  const cut = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== "" && v !== null));
  return cut({ number: al + " " + num, status,
    departure: cut({ airport: { iata: f.o }, scheduledTime: siT(f.out_s, f.otz), revisedTime: siT(f.out_a || f.out_e, f.otz), runwayTime: siT(f.off_a, f.otz), terminal: f.term_o, gate: f.gate_o }),
    arrival: cut({ airport: { iata: f.d }, scheduledTime: siT(f.in_s, f.dtz), revisedTime: siT(f.in_a || f.in_e, f.dtz), runwayTime: siT(f.on_a, f.dtz), terminal: f.term_d, gate: f.gate_d, baggageBelt: f.bag }),
    aircraft: cut({ reg: f.reg, model: AC_NAME[String(f.type || "").toUpperCase()] || f.type }) });
}
async function standIn(st, env, now, al, num, date) {
  const k = "fac:" + al + num + "_" + date, r = await st.get(k);
  if (!r || !env.FA_KEY) return null;                       // only flights on someone's trip have a record; searches never spend the second source
  const F = r.v && r.v.found ? r.v.flight : null, toDep = (r.dep - now) / 60000;
  const toArr = F && (F.in_e || F.in_s) ? (Date.parse(F.in_e || F.in_s) - now) / 60000 : 999;
  const maxAge = !F ? 0 : F.in_a || F.cancelled ? Infinity : F.off_a || F.out_a ? (toArr < 40 ? 10 : 20) : toDep > 180 ? 90 : toDep > 60 ? 30 : 15;   // minutes
  if ((!F || now - (r.at || 0) > maxAge * 60000) && (r.si || 0) < SI_FLIGHT) {
    const b = (await st.get("fa")) || {};
    if (b.month !== faMonth(now) || (b.spent || 0) < SI_MONTH) {
      r.si = (r.si || 0) + 1;
      const x = await faFlight(st, env, now, r.ident, r.date, r.o, F && F.inbound);
      if (x.v && x.v.found) { r.v = x.v; r.at = now; await faFeed(st, k, x.v.flight, now); }
      await st.put(k, r);
    }
  }
  const f = r.v && r.v.found ? r.v.flight : null;
  return f ? { body: JSON.stringify([siShape(f, al, num)]), at: r.at || now } : null;
}
// Trip flights registered by the apps: asked at three moments only (about 14 h, 3 h and 60 min before departure),
// and not at all once the gate and the aircraft/inbound flight are already known.
let FBD = null;
const POS_ONCE = "UA2383_2026-12-22";
const FA_CP = [[14 * 60, 180, "a"], [180, 60, "b"], [60, 0, "c"]];
async function runFa(st, env, now) {
  if (!env.FA_KEY) return;
  const all = await st.list({ prefix: "fac:" });
  if (new Date(now).getUTCMinutes() % 30 === 0) for (const [ik, ir] of await st.list({ prefix: "ifa:" })) if (now > (ir.at || ir.out || 0) + 24 * 3600000) await st.delete(ik);
  let n = 0;
  for (const [k, r] of all) {
    if (now > r.dep + 6 * 3600000) { await st.delete(k); continue; }
    if (r.w) continue; // a watched flight: looked at only when someone taps Refresh, never on the timer
    const mins = (r.dep - now) / 60000, cp = FA_CP.find((c) => mins <= c[0] && mins > c[1]);
    // pushback: the free signal often cannot see the ramp. Ask once, a few minutes after the expected departure,
    // and once more 15 minutes later if the flight had not left yet. Skipped when the signal already saw it.
    if (!cp) {
      // Fallback, only while the free signal is refusing us: ask the second source for the takeoff and for the landing.
      // At most two tries each, 15 minutes apart, and never past the monthly allowance (faFlight enforces it).
      {
        const Fb = r.v && r.v.flight, lvb = [...(await st.list({ prefix: "lv:" }))].filter(([, q]) => String(q.nm || "").replace(/[^A-Za-z0-9]/g, "") === String(r.nm || k.slice(4).split("_")[0]).replace(/[^A-Za-z0-9]/g, "") && Math.abs(q.dep - r.dep) < 6 * 3600000).sort((a, b) => (b[1].regAt || 0) - (a[1].regAt || 0))[0];
        const blind = lvb && (lvb[1].feedErr === 429 || ((await st.get("feedpause")) || 0) > now);
        const outT = Fb && Fb.out_a ? Date.parse(Fb.out_a) || 0 : now > r.dep + 25 * 60000 ? r.dep + 10 * 60000 : 0;
        FBD = { k, blind: !!blind, lv: lvb ? lvb[0] : null, outT, mins: Math.round(mins) };
        // the real gate-arrival time: one look about 15 minutes after landing, only if nothing has reported it yet (signal blocked or not)
        const needGate = lvb && lvb[1].ev.land && !lvb[1].ev.gate && !(Fb && Fb.in_a) && now > lvb[1].ev.land + 15 * 60000 && now < lvb[1].ev.land + 3 * 3600000 && !((r.fb || {}).gate || {}).n;
        if ((blind || needGate) && outT && now < r.dep + 12 * 3600000) {
          const [lk, q] = lvb, B = r.fb || { off: { n: 0, at: 0 }, land: { n: 0, at: 0 } };
          if (!B.gate) B.gate = { n: 0, at: 0 };
          const inT = Fb && (Fb.on_e || Fb.in_e) ? Date.parse(Fb.on_e || Fb.in_e) || 0 : 0;
          const want = !q.ev.off && now > Math.max(outT + 20 * 60000, Fb && Fb.off_e ? (Date.parse(Fb.off_e) || 0) + 4 * 60000 : 0) ? "off" : q.ev.off && !q.ev.land && inT && now > inT + 3 * 60000 ? "land" : "";
          if (needGate) { FBD.gate = true; }
          FBD.want = want; FBD.B = B; FBD.inT = inT; FBD.n = n;
          const wantG = !want || !blind ? (needGate ? "gate" : "") : want;
          if (wantG && B[wantG].n < (wantG === "gate" ? 1 : 2) && now - B[wantG].at >= 15 * 60000 && n++ < 6) {
            B[wantG] = { n: B[wantG].n + 1, at: now }; r.fb = B;
            const x = await faFlight(st, env, now, r.ident, r.date, r.o, Fb && Fb.inbound);
            if (x.v && x.v.found) { r.v = x.v; r.at = now; await faFeed(st, k, x.v.flight, now); }
            await st.put(k, r);
            const G = x.v && x.v.found ? x.v.flight : null, say = async (a, b) => { for (const uid of Object.keys(q.subs || {})) { await tell(st, uid, a, b, now); } };
            const offA = G && G.off_a ? Date.parse(G.off_a) || 0 : 0, onA = G && G.on_a ? Date.parse(G.on_a) || 0 : 0, inA = G && G.in_a ? Date.parse(G.in_a) || 0 : 0;
            let ch = false;
            { const cur = await st.get(lk); if (cur) Object.assign(q, cur); }   // the plane lane may have moved on while we were asking
            if (offA && !q.ev.off) { q.ev.off = offA; ch = true; await say(q.nm + " took off", hhmm(offA, q.O.off) + " from " + q.O.c); }
            if (onA && !q.ev.land) { q.ev.land = onA; ch = true; await say(q.nm + " landed", "At " + q.D.c + ", " + hhmm(onA, q.D.off)); for (const uid of Object.keys(q.subs || {})) await landed(st, uid, q.nm, q.ev.off, now); }
            if (inA && !q.ev.gate) { q.ev.gate = inA; ch = true; }
            if (ch) await st.put(lk, q);
            continue;
          }
        }
      }
      // One real position from the second source, asked for by the owner as a one-time look (this flight only).
      if (k === "fac:" + POS_ONCE && !r.posOnce) {
        const lvp = [...(await st.list({ prefix: "lv:" }))].filter(([, q]) => String(q.nm || "").replace(/[^A-Za-z0-9]/g, "") === k.slice(4).split("_")[0] && Math.abs(q.dep - r.dep) < 6 * 3600000).sort((a, b) => (b[1].regAt || 0) - (a[1].regAt || 0))[0];
        if (lvp && lvp[1].ev.off && !lvp[1].ev.land) {
          r.posOnce = now;
          let fid = r.v && r.v.flight && r.v.flight.fid;
          if (!fid) { const x = await faFlight(st, env, now, r.ident, r.date, r.o, r.v && r.v.flight && r.v.flight.inbound); if (x.v && x.v.found) { r.v = x.v; r.at = now; fid = x.v.flight.fid; } }
          await st.put(k, r);
          if (fid) {
            const pz = await faGet(st, env, now, "/flights/" + encodeURIComponent(fid) + "/position");
            const lp = pz.j && pz.j.last_position;
            r.posRes = lp ? "ok" : pz.stop ? "limit" : "err " + (pz.err == null ? "no position" : pz.err); await st.put(k, r);
            if (lp && lp.latitude != null && lp.longitude != null) {
              const [lk, q] = lvp; q.last = { t: now, g: false, gs: Math.round(lp.groundspeed || 0), alt: Math.round((lp.altitude || 0) * 100), lat: lp.latitude, lon: lp.longitude, src: "fa" }; q.st = q.st || {}; q.st.air = true;
              await st.put(lk, q);
            }
          }
          continue;
        }
      }
      const F0 = r.v && r.v.flight, due = Math.max(r.dep, F0 && F0.out_e ? Date.parse(F0.out_e) || 0 : 0) + 7 * 60000, P = r.push || { n: 0, at: 0 };
      if (now < due || now > r.dep + 4 * 3600000 || (F0 && F0.out_a) || P.n >= 2 || (P.at && now - P.at < 15 * 60000)) continue;
      const lv = [...(await st.list({ prefix: "lv:" }))].filter(([, q]) => String(q.nm || "").replace(/[^A-Za-z0-9]/g, "") === String(r.nm || k.slice(4).split("_")[0]).replace(/[^A-Za-z0-9]/g, "") && Math.abs(q.dep - r.dep) < 6 * 3600000).sort((a, b) => (b[1].regAt || 0) - (a[1].regAt || 0))[0];
      if (lv && (lv[1].ev.push || lv[1].ev.off)) { r.push = { n: 2, at: now }; await st.put(k, r); continue; }
      if (n++ >= 6) break;
      r.push = { n: P.n + 1, at: now };
      const x = await faFlight(st, env, now, r.ident, r.date, r.o, F0 && F0.inbound);
      if (x.v && x.v.found) { r.v = x.v; r.at = now; await faFeed(st, k, x.v.flight, now); }
      await st.put(k, r);
      const out = x.v && x.v.found && x.v.flight.out_a ? Date.parse(x.v.flight.out_a) : 0;
      if (out && lv) {
        const [lk, q0] = lv, q = (await st.get(lk)) || q0, had = q.ev.push || q.ev.off;
        if (!q.ev.push) { q.ev.push = out; await st.put(lk, q); }
        if (!had) for (const uid of Object.keys(q.subs || {})) {
          await tell(st, uid, q.nm + " pushed back", "Left the gate at " + q.O.c + ", " + hhmm(out, q.O.off), now);
        }
      }
      continue;
    }
    if ((r.cp || {})[cp[2]]) continue;
    const F = r.v && r.v.flight;
    r.cp = { ...(r.cp || {}), [cp[2]]: now };
    // the two early looks are skipped once the gate and the plane are known; the look in the last hour always runs,
    // because that is when the airline posts its real arrival estimate (and late gate or belt changes) for the far end
    if (cp[2] !== "c" && F && F.gate_o && (F.reg || (F.inbound && F.inbound.ident))) { await st.put(k, r); continue; }
    if (n++ >= 6) break;
    const x = await faFlight(st, env, now, r.ident, r.date, r.o, F && F.inbound);
    if (x.v && x.v.found) { r.v = x.v; r.at = now; await faFeed(st, k, x.v.flight, now); }
    r.last = x.stop ? "limit" : x.err != null ? "err " + x.err : x.v && !x.v.found ? "not found" : "ok";
    await st.put(k, r);
  }
}
const fareTell = (st, now) => (uid, t, b) => tell(st, uid, t, b, now, [t, b]);
let CRON_AT = 0;
export async function handle(req, env, st) {
  const H = cors(req);
  const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...H, "content-type": "application/json", "cache-control": "no-store" } });
  const url = new URL(req.url);
  const p = url.pathname;
  const now = Date.now();
  // Wi-Fi of one United plane, by tail number. For travelers and for someone following a shared trip.
  // the airport's own weather report, for the airport of a flight someone looks at; the app decides if it is recent enough to be called Actual
  const wxFor = async () => { const ap = String(url.searchParams.get("ap") || "").toUpperCase(); return /^[A-Z]{3}$/.test(ap) ? J({ ap, now: await obs(st, ap, ICAO4(ap), now, tfetch) }) : J({ error: "airport", message: "Not an airport code" }, 400); };
  const tafFor = async () => { const ap = String(url.searchParams.get("ap") || "").toUpperCase(); if (!/^[A-Z]{3}$/.test(ap)) return J({ error: "airport", message: "Not an airport code" }, 400); const v = await taf(st, ap, ICAO4(ap), now, tfetch); return v ? J({ ap, ...v }) : J({ error: "feed", message: "The forecast source did not answer" }, 502); };
  const wifiFor = async () => { const reg = String(url.searchParams.get("reg") || "").toUpperCase(); return /^N[A-Z0-9]{2,5}$/.test(reg) ? wifi(st, reg, now, tfetch).then((v) => v.err ? J({ error: "feed", message: "The Wi-Fi source did not answer" }, 502) : J(v)) : J({ kind: "unk" }); };
  if (p.startsWith("/wh/")) {
    if (req.method !== "POST" || p.length < 60 || p.slice(4) !== (await st.get("whkey"))) return J({ error: "notfound" }, 404);
    return J({ ok: await hook(st, req, now) });
  }
  if (p === "/") return J({ ok: true, service: "travel-relay", build: 99, requests: countInfo(), near: await nearInfo(st, day(now)), fares: await fareInfo(env, st, now), wifi: (await st.get("wfl")) || null, airportReport: (await st.get("obl")) || null, airportForecast: (await st.get("tfl")) || null, pastWeek: [...(await st.list({ prefix: "hist:" }))].map(([k, v]) => ({ k: k.slice(5), day: v.day || null, days: v.days ? v.days.filter((q) => q.late != null).length : null, landings: v.days ? v.days.filter((q) => q.la != null).map((q) => q.la + (q.gap == null ? "" : " gap " + q.gap)) : null, toTakeoff: v.days ? v.days.filter((q) => q.tk).length : null, err: v.err || null, lastFailMin: v.failAt ? Math.round((now - v.failAt) / 60000) : null, tries: (v.bad || v.fails || 0) + (v.busy || 0) })), feeder: { lastAgeS: FED.at ? Math.round((now - FED.at) / 1000) : null, tails: Object.keys(FED.ac), heard: Object.fromEntries(Object.entries(FED.ac).map(([t, a]) => [t, a ? { cs: String(a.flight || "").trim(), alt: a.alt_baro, gs: a.gs, lat: a.lat == null ? null : Math.round(a.lat * 100) / 100, lon: a.lon == null ? null : Math.round(a.lon * 100) / 100, vr: a.baro_rate } : null])), used: FED.n, refused: FED.bad, trigger: await (async () => { const k = await st.get("fedkick"); return { on: !!env.GH_TOKEN, lastAgeS: k && k.at ? Math.round((now - k.at) / 1000) : null, status: k ? k.s : null, today: k && k.day === day(now) ? k.n : 0 }; })() }, mainSourceRefusedMinAgo: await (async () => { const d = await st.get("adbdown"); return d ? Math.round((now - d) / 60000) : null; })(), guards: { signal: { tiers: SIG_TIER, perMinute: SIG_MIN, perPersonLookups: SIG_USER, held: FEEDN.held }, flightData: { allPerDay: ALL_CAP, usedToday: await allUsed(st, now), perPerson: DAY_CAP, unitsPerMonth: MONTH_UNITS, unitsThisMonth: await monthUsed(st, now) }, flightAware: { perMonthUSD: FA_LIMIT, perDay: FA_DAY, perMinute: FA_MIN } }, feeds: { day: FEEDN.day, used: FEEDN.n, by: Object.entries(FEEDN.by).reduce((o, [k, v]) => { const kk = k.startsWith("app:") ? "app" : k; o[kk] = { n: (o[kk] ? o[kk].n : 0) + v.n, ok: (o[kk] ? o[kk].ok : 0) + v.ok }; return o; }, {}), budget: Object.fromEntries(FEEDS.map((f) => [f.id, f.budget])), restingMin: Object.fromEntries(Object.entries(FEEDN.cool).map(([k, v]) => [k, Math.max(0, Math.round((v - now) / 60000))])), lastErr: FEEDN.err }, cron: await (async () => { const k = await st.get("cronmark"); return k ? { ageS: Math.round((now - k.at) / 1000), steps: k.steps } : null; })(), faErr: (await st.get("faerr")) || null, fac: [...(await st.list({ prefix: "fac:" }))].map(([k, r]) => ({ k: k.slice(4), nm: r.nm, dep: r.dep, cp: Object.keys(r.cp || {}), push: r.push || null, fb: r.fb || null, last: r.last || null, has: !!(r.v && r.v.flight), out: !!(r.v && r.v.flight && r.v.flight.out_a), off: !!(r.v && r.v.flight && r.v.flight.off_a), standIn: r.si || 0, ageMin: r.at ? Math.round((now - r.at) / 60000) : null, posOnce: r.posOnce || null, posRes: r.posRes || null, hops: r.hopsN ? { tries: r.hopsN, last: r.hopsLast || null, flights: r.hops ? r.hops.list.map((h) => h.ident + " " + h.from + "-" + h.to) : [] } : null })), alertPlan: (await st.get("wh")) || null, alerts: { moved: (await st.get("whr")) || null, on: [...(await st.list({ prefix: "sb:" }))].map(([k, q]) => ({ k: k.slice(3), n: q.n || 0, on: !!q.id, code: q.code, tries: q.tries })), trial: (await st.get("wht")) || null, err: (await st.get("hkerr")) || null }, outbox: (await st.list({ prefix: "ob:" })).size, outboxErr: (await st.get("oberr")) || null, weather: [...(await st.list({ prefix: "wx:" }))].map(([k, w]) => ({ ap: k.slice(3), code: w.code == null ? null : w.code, ageMin: w.at ? Math.round((now - w.at) / 60000) : null })), flights: [...(await st.list({ prefix: "fl:" }))].map(([k, r]) => ({ k: k.slice(3), s: r.s || null, ageMin: r.t ? Math.round((now - r.t) / 60000) : null, triedMin: r.tried ? Math.round((now - r.tried) / 60000) : null, times: r.feD || null, feed: r.m ? { st: r.m.st || null, sched: hhmm(r.m.sD, r.m.oD), dep: hhmm(r.m.eD, r.m.oD), runway: r.m.rwD ? hhmm(r.m.rwD, r.m.oD) : null, arr: hhmm(r.m.eA, r.m.oA), runwayArr: r.m.rwA ? hhmm(r.m.rwA, r.m.oA) : null } : null, leftGate: r.fa && r.fa.out ? hhmm(r.fa.out, r.oD || 0) : null, second: r.fa ? Math.round((now - r.fa.at) / 60000) : null, inbound: r.inb && r.inb.id ? r.inb.id : null, inboundLooks: (r.inb && r.inb.fn) || 0 })), feedPausedMin: Math.max(0, Math.round((((await st.get("feedpause")) || 0) - now) / 60000)), live: [...(await st.list({ prefix: "lv:" }))].map(([k, q]) => ({ k: k.slice(3), ev: Object.keys(q.ev || {}), lastAgeS: q.last ? Math.round((now - q.last.t) / 1000) : null, air: q.last ? !q.last.g : null, polledAgeS: q.polled ? Math.round((now - q.polled) / 1000) : null, nm: q.nm, dep: q.dep, est: q.est ? { land: hhmm(q.est.e, q.D.off), ageMin: Math.round((now - q.est.at) / 60000) } : null, regAt: q.regAt || 0, miss: q.miss || 0, feedErr: q.feedErr == null ? null : q.feedErr, depInMin: Math.round((q.dep - now) / 60000), cs: q.cs || null })), liveErr: (await st.get("liveerr")) || null, alertErr: (await st.get("alerterr")) || null, ownerCodeSet: !!env.OWNER_CODE, flightKeySet: !!env.FLIGHT_KEY, faKeySet: !!env.FA_KEY, fa: env.FA_KEY ? faPub((await st.get("fa")) || {}) : null, faaEvents: (await st.get("faadbg:events")) || null, faaOps: (await st.get("faadbg:ops")) || null });
  if (p === "/cron") {
    if (!env.OWNER_CODE || req.headers.get("x-internal") !== env.OWNER_CODE) return J({ error: "notfound" }, 404);
    const mark = { at: now, steps: [] };
    if (!FEEDN.loaded) { const s0 = await st.get("feedn"); if (s0 && s0.day === day(now) && !FEEDN.day) { FEEDN.day = s0.day; FEEDN.n = s0.n || {}; FEEDN.by = s0.by || {}; } FEEDN.loaded = true; }
    // a run that is still going is not joined by a second one (each would ask the feeds again); after 3 minutes it counts as lost
    if (now - CRON_AT < 3 * 60000) return J({ ok: true, busy: true });
    CRON_AT = now;
    try {
    // the FAA is asked alongside the rest, so a slow answer there does not delay the planes; only the notifications wait for it
    const faaJob = Promise.all([
      (async () => { try { await faaPull(st, "events"); mark.steps.push("faa"); } catch (e) { mark.steps.push("faa!" + String(e).slice(0, 80)); } })(),
      (async () => { try { const o = MEM.get("faa:ops"); if (!o || now - o.at > 600000) await faaPull(st, "ops"); mark.steps.push("ops"); } catch (e) { mark.steps.push("ops!" + String(e).slice(0, 80)); } })(),
    ]);
    await st.put("cronmark", mark);
    // Each source has its own lane: a slow or refusing one delays only itself. Notifications about times wait for the FAA answer.
    const lane = (key, name, fn) => fn().catch((e) => { mark.steps.push(name + "!"); return st.put(key, { at: now, err: String(e).slice(0, 200) }); });
    await Promise.all([
      (async () => { try { mark.steps.push("note " + (await runNote(st, now))); } catch (e) { mark.steps.push("note!" + String(e).slice(0, 60)); } })(),
      lane("faerr", "fa", async () => { await runFa(st, env, now); mark.steps.push("fa " + JSON.stringify(FBD)); }),
      lane("liveerr", "planes", async () => { await fedLoad(st); await Promise.all([fedKick(st, env, now).then((x) => mark.steps.push("feeder " + x)).catch(() => {}), runLive(st, now)]); mark.steps.push("planes"); }),
      lane("wherr", "alerts plan", async () => { await alertPlan(env, st, now); }),
      lane("trkerr", "history", async () => { await track.start(st, now); }),
      lane("histerr", "past week", async () => { await histOld(env, st, now); }),
      lane("fareerr", "fares", async () => { mark.steps.push("fares " + (await runFares(env, st, now, fareTell(st, now)))); }),
      lane("warnerr", "usage", async () => { const w = await warnTake(st); if (w) { await tell(st, "owner", w[0], w[1], now, w); mark.steps.push("usage warning"); } }),
      lane("oberr", "outbox", async () => { await runOutbox(st, now); }),
      lane("alerterr", "flights", async () => { await faaJob; await runAlerts(env, st, now); mark.steps.push("flights"); }),
    ]);
    mark.steps.push("done " + (Date.now() - now) + "ms"); await st.put("cronmark", mark);
    await st.put("feedn", { day: FEEDN.day, n: FEEDN.n, by: FEEDN.by });
    } finally { CRON_AT = 0; }
    if (Math.floor(now / 60000) % 30 === 0) { await fareTidy(st, now); for (const [k, v] of await st.list({ prefix: "adb:" })) if (now - v.t > 24 * 3600000) await st.delete(k);
      for (const [k, v] of await st.list({ prefix: "log:" })) if (now - (v.at || 0) > 3 * 86400000) await st.delete(k);
      for (const [k, v] of await st.list({ prefix: "hist:" })) if (now - Math.max(v.at || 0, v.failAt || 0) > 3 * 86400000) await st.delete(k); }
    return J({ ok: true });
  }
  if (p === "/faa/events" || p === "/faa/ops") {
    const k = "faa:" + p.slice(5);
    let v = MEM.get(k) || (await st.get(k));
    if (!v || now - v.at > 900000) return J({ error: "stale", message: "No fresh FAA data" }, 503);
    return new Response(v.body, { headers: { ...H, "content-type": "application/json", "cache-control": "no-store", "x-updated": String(v.at) } });
  }
  if (p === "/feed/want") { await fedLoad(st); return J({ ok: true, tails: await fedWant(st, now), lastAgeS: FED.at ? Math.round((now - FED.at) / 1000) : null }); }
  if (p === "/near/want" || p === "/near/put") {
    if (!(await ghOidc((req.headers.get("authorization") || "").replace(/^Bearer\s+/i, ""), now))) return J({ error: "auth", message: "Not the scan job" }, 401);
    if (p === "/near/want") return J({ cells: wanted(now) });
    let b = null; try { b = JSON.parse((await req.text()).slice(0, 600000)); } catch (e) {}
    return J({ ok: true, n: await heard(st, b, now) });
  }
  if (p === "/feed" && req.method === "POST") {
    const P = await ghOidc((req.headers.get("authorization") || "").replace(/^Bearer\s+/i, ""), now);
    if (!P) { FED.bad++; return J({ error: "auth", message: "Not the feeder" }, 401); }
    let b = null; try { b = JSON.parse((await req.text()).slice(0, 20000)); } catch (e) {}
    if (!b || typeof b.ac !== "object" || !b.ac) return J({ error: "body", message: "Nothing to store" }, 400);
    const want = await fedWant(st, now), ac = {}, num = (v) => (typeof v === "number" && isFinite(v) ? v : null);
    for (const t of want) {
      if (!(t in b.ac)) continue;
      const a = b.ac[t];
      ac[t] = a && typeof a === "object" ? { r: t, flight: String(a.flight || "").slice(0, 9), lat: num(a.lat), lon: num(a.lon), alt_baro: a.alt_baro === "ground" ? "ground" : num(a.alt_baro), gs: num(a.gs), baro_rate: num(a.baro_rate), t: String(a.t || "").slice(0, 6), seen: num(a.seen) || 0, seen_pos: num(a.seen_pos) } : null;
      if (ac[t] && ac[t].lat == null) { delete ac[t].lat; delete ac[t].lon; }
      if (ac[t] && ac[t].seen_pos == null) delete ac[t].seen_pos;
    }
    FED.at = now; FED.ac = ac; FED.loaded = true;
    await st.put("fed", { at: now, ac });
    // use the reading at once instead of waiting for the timer, also when the direct feeds are resting after a refusal.
    // The feeder waits 15 seconds for its answer, so it never waits on us for more than 10.
    if (Object.values(ac).some(Boolean)) {
      await st.delete("feedpause");
      await Promise.race([runLive(st, now).catch((e) => st.put("liveerr", { at: now, err: String(e).slice(0, 200) })), new Promise((z) => setTimeout(z, 10000))]);
    }
    return J({ ok: true, stored: Object.keys(ac).length });
  }
  if (p === "/push/key") return J({ ok: true, key: (await vapid(st)).pub });
  if (p === "/push/next") {
    const h = (url.searchParams.get("e") || "").toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(h)) return J({ messages: [] });
    return lock("pm:" + h, async () => {
      const q = (await st.get("pm:" + h)) || [], ack = url.searchParams.get("ack") || "";
      // ack = the phone has shown this one (its text came inside the notification): take it off the waiting list
      if (ack) { const left = q.filter((m) => m.id !== ack); if (left.length !== q.length) { if (left.length) await st.put("pm:" + h, left); else await st.delete("pm:" + h); await st.put("pd:" + h, now); } return J({ ok: true }); }
      if (q.length) { await st.delete("pm:" + h); await st.put("pd:" + h, now); }
      return J({ messages: q.slice(-5) });
    });
  }
  if (!env.OWNER_CODE || !env.FLIGHT_KEY) return J({ error: "setup", message: "Relay is not set up yet" }, 503);

  // someone following a shared trip: can read that trip and its flights, nothing else
  const ft = (req.headers.get("x-follow") || "").trim();
  if (ft) {
    if (!/^[a-f0-9]{20}$/.test(ft)) return J({ error: "follow", message: "This trip link is not valid" }, 401);
    const sid = await st.get("s:" + ft);
    const su = sid && (await st.get("u:" + sid));
    if (!su || sid !== "owner" || su.blocked || su.share !== ft) return J({ error: "follow", message: "This trip is no longer shared" }, 401);
    const tr = (await st.get("t:" + sid)) || { flights: [], trip: null, ts: 0 };
    if (p === "/follow") return J({ ok: true, name: su.name, flights: tr.flights || [], trip: tr.trip || null, ts: tr.ts || 0 });
    if (p === "/wifi") return wifiFor();
  if (p === "/wx") return wxFor();
  if (p === "/taf") return tafFor();
    const m = /^\/adb\/flights\/number\/([A-Z0-9]+)\/(\d{4}-\d\d-\d\d)$/.exec(p);
    if (!m || req.method !== "GET" || !(tr.flights || []).some((f) => f.c + f.n === m[1] && f.date === m[2])) return J({ error: "path", message: "Not part of this trip" }, 400);
    const path = p.slice(4), ck = path + url.search;
    let c = cget(ck, 300);
    if (!c && ((await allUsed(st, now)) + 2 > ALL_CAP || (await monthUsed(st, now)) + 2 > MONTH_UNITS)) return J({ error: "cap", message: "The app has used its flight data for today. Back tomorrow." }, 429);
    if (!c) {
      let r, rb;
      try { r = await tfetch(UP + path + url.search, { headers: { "x-api-market-key": env.FLIGHT_KEY, accept: "application/json" } }); rb = await r.text(); }
      catch (e) { await addTotal(st, now, 2, true); return J({ error: "feed", message: "The flight data source did not answer. Try again." }, 504); }
      c = { status: r.status, body: rb, ct: r.headers.get("content-type") || "application/json" };
      if (r.ok || r.status === 204 || r.status === 404) cset(ck, c);
      if (r.ok) { await safely(() => track.main(st, m[1], m[2], JSON.parse(rb), now, 2)); await flFeed(st, path, rb, now); }
      note(su, "followers checked " + m[1], r.ok ? 2 : 0, now);
      await addTotal(st, now, 2, r.ok);
      await st.put("u:" + sid, su);
    }
    return new Response(c.status === 204 ? null : c.body, { status: c.status, headers: { ...H, "content-type": c.ct, "cache-control": "no-store" } });
  }

  // who is asking
  let owner = false, u = null, id = null;
  const oc = req.headers.get("x-owner");
  if (oc) {
    const f = (await st.get("fail")) || { n: 0, t: 0 };
    if (now - f.t > 900000) f.n = 0;
    if (f.n >= 10) return J({ error: "locked", message: "Too many wrong codes. Try again in 15 minutes." }, 429);
    if (await same(oc, env.OWNER_CODE)) owner = true;
    else { await st.put("fail", { n: f.n + 1, t: now }); return J({ error: "code", message: "Wrong owner code" }, 401); }
    id = "owner";
    u = (await st.get("u:owner")) || { name: "Owner", made: now, owner: true };
  } else {
    id = (req.headers.get("x-user") || "").trim();
    if (!/^[a-f0-9]{20}$/.test(id)) return J({ error: "invite", message: "This app needs an invite link" }, 401);
    u = await st.get("u:" + id);
    if (!u) return J({ error: "invite", message: "This invite is no longer valid" }, 401);
    if (u.blocked) return J({ error: "blocked", message: "Access is turned off" }, 403);
  }
  const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};

  if (p === "/me") {
    note(u, "opened the app", 0, now);
    await st.put("u:" + id, u);
    return J({ ok: true, name: u.name, owner, units: u.units || 0, cap: capOf(u), alerts: alertsOn(u, id), phones: (u.push || []).length, role: isFol(u) ? "follower" : "traveler", ...(isFol(u) ? { lvl: u.lvl, follows: await ownerName(st, u.fol) } : {}), ...(owner ? {} : { by: await ownerName(st, "owner") }) });
  }
  // Fares: travelers only. The free searches are shared by everyone, and only the relay knows the key.
  if (p === "/fares" || (p.startsWith("/fares/") && req.method === "POST")) {
    if (isFol(u)) return J({ error: "follow", message: "Fares are for travelers" }, 403);
    const [a, s] = await fares(p, body, id, env, st, now, fareTell(st, now)); return J(a, s);
  }
  // a follower picks how much to be told
  if (p === "/level" && req.method === "POST") {
    if (!isFol(u) || !LVL.includes(body.lvl)) return J({ error: "level", message: "Pick all, important or landing" }, 400);
    u.lvl = body.lvl; await st.put("u:" + id, u);
    return J({ ok: true, lvl: u.lvl });
  }
  if (p === "/join" && req.method === "POST") {
    const n = String(body.name || "").replace(/[<>]/g, "").trim().slice(0, 30);
    if (!n) return J({ error: "name", message: "Name is needed" }, 400);
    u.name = n;
    note(u, "opened the app", 0, now);
    await st.put("u:" + id, u);
    return J({ ok: true, name: n, owner });
  }
  if (p.startsWith("/adb/") && req.method === "GET") {
    const path = p.slice(4);
    if (!OK_PATH.test(path) || path.includes("..") || /^\/flights\/(number|reg)\/[^/]+\/[^/]+\/./.test(path)) return J({ error: "path", message: "Not allowed" }, 400);
    const c = cost(path);
    // "_man=1" = the person tapped Refresh. It is taken off before the request goes on, so it changes neither the answer nor the sharing.
    const man = url.searchParams.get("_man") === "1"; if (man) url.searchParams.delete("_man");
    const fmS = man ? /^\/flights\/number\/([A-Z0-9]{2})(\d{1,4})\/(\d{4}-\d\d-\d\d)$/.exec(path) : null;
    // What one person's app has fetched is shared with everyone following the same flight:
    // a fresh stored answer is free for all, and someone at their daily limit still gets the latest answer anyone got.
    const ck = path + url.search;
    let hit = cget(ck, ttl(path));
    const kept = hit ? null : await st.get("adb:" + ck);
    if (!hit && kept && now - kept.t < ttl(path) * 1000) hit = kept;
    const overMe = u.day === day(now) && !owner && (u.units || 0) + c > capOf(u), overMonth = !hit && (await monthUsed(st, now)) + c > MONTH_UNITS, overAll = overMonth || (!hit && (await allUsed(st, now)) + c > ALL_CAP);
    if (!hit && (overMe || overAll)) {
      if (kept && now - kept.t < 12 * 3600000) {
        note(u, what(path), 0, now, kept.status === 200 ? brief(path, kept.body) : null);
        await st.put("u:" + id, u);
        return new Response(kept.status === 204 ? null : kept.body, { status: kept.status, headers: { ...H, "content-type": kept.ct, "cache-control": "no-store", "x-cache": "shared", "x-age": String(Math.round((now - kept.t) / 1000)) } });
      }
      return J({ error: "cap", message: overMe ? "Daily limit reached. Try again tomorrow." : overMonth ? "The app has used its flight data for this month." : "The app has used its flight data for today. Back tomorrow." }, 429);
    }
    if (hit) {
      note(u, what(path), 0, now, hit.status === 200 ? brief(path, hit.body) : null);
      await st.put("u:" + id, u);
      if (fmS && hit.status === 200) { await flOpen(st, id, fmS); await flFeed(st, path, hit.body, now); await markSeen(st, id, fmS, now); }
      return new Response(hit.status === 204 ? null : hit.body, { status: hit.status, headers: { ...H, "content-type": hit.ct, "cache-control": "no-store", "x-cache": "hit" } });
    }
    // While the main source is refusing ("too many requests"), a trip flight is answered by the stand-in, and the main source is retried every 30 minutes.
    const fm = /^\/flights\/number\/([A-Z0-9]{2})(\d{1,4})\/(\d{4}-\d\d-\d\d)$/.exec(path), down = (await st.get("adbdown")) || 0;
    const viaSI = async () => {
      const si = fm ? await standIn(st, env, now, fm[1], fm[2], fm[3]) : null;
      if (!si) return null;
      note(u, what(path), 0, now, brief(path, si.body)); await st.put("u:" + id, u);
      return new Response(si.body, { status: 200, headers: { ...H, "content-type": "application/json", "cache-control": "no-store", "x-cache": "standin", "x-age": String(Math.round((now - si.at) / 1000)) } });
    };
    if (fm && down && now - down < 30 * 60000) { const a = await viaSI(); if (a) return a; }
    let r, txt;
    try { r = await tfetch(UP + path + url.search, { headers: { "x-api-market-key": env.FLIGHT_KEY, accept: "application/json" } }); txt = await r.text(); }
    catch (e) {
      await addTotal(st, now, c, true);   // no answer in time: it may still be charged, so it is counted
      if (kept && now - kept.t < 12 * 3600000) return new Response(kept.status === 204 ? null : kept.body, { status: kept.status, headers: { ...H, "content-type": kept.ct, "cache-control": "no-store", "x-cache": "shared", "x-age": String(Math.round((now - kept.t) / 1000)) } });
      return J({ error: "feed", message: "The flight data source did not answer. Try again." }, 504);
    }
    const ct = r.headers.get("content-type") || "application/json";
    if (r.status === 429) { await st.put("adbdown", now); const a = await viaSI(); if (a) return a; }
    else if (r.ok && down) await st.delete("adbdown");
    if (r.ok || r.status === 204 || r.status === 404) cset(ck, { status: r.status, body: txt, ct });
    if (r.ok && txt.length < 100000) await st.put("adb:" + ck, { t: now, status: r.status, body: txt, ct });
    if (r.ok) await logFlight(st, now, path, txt);
    note(u, what(path), r.ok ? c : 0, now, r.ok ? brief(path, txt) : null);
    await st.put("u:" + id, u);
    await addTotal(st, now, c, r.ok);
    if (fmS && r.ok) await flOpen(st, id, fmS);
    if (r.ok) await flFeed(st, path, txt, now);
    if (fmS && r.ok) await markSeen(st, id, fmS, now);   // everyone else following this flight gets it from the next minute's run
    return new Response(r.status === 204 ? null : txt, { status: r.status, headers: { ...H, "content-type": ct, "cache-control": "no-store" } });
  }
  // The past week of a trip flight, and what changed on it today (logOnly: just what changed, never a lookup). The week is looked up once a day at most per flight and
  // route, whoever asks, and only while the flight is on the asking person's trip. It stops at the same limits as the
  // background checks, so it can never take what a trip in progress needs.
  if (p === "/hist" && req.method === "POST") {
    const k = String(body.k || ""), o = String(body.o || ""), d = String(body.d || ""), m = /^([A-Z0-9]{2})(\d{1,4})_(\d{4}-\d\d-\d\d)$/.exec(k);
    if (!m || !/^[A-Z]{3}$/.test(o) || !/^[A-Z]{3}$/.test(d)) return J({ error: "path", message: "Unknown flight" }, 400);
    const tr = (await tripOf(st, id, u)) || {}, F = (tr.flights || []).find((f) => f.c + f.n === m[1] + m[2] && f.date === m[3]);
    if (!F || (F.o && F.o !== o) || (F.d && F.d !== d)) return J({ ok: true, off: true, days: null, log: [] });
    const hk = "hist:" + m[1] + m[2] + ":" + o + d, today = day(now);
    let h = (await st.get(hk)) || {};
    if (!body.logOnly && histDue(h, now)) {
      const mine = u.day === today && !owner && (u.units || 0) + HIST_UNITS > capOf(u);
      if (!mine && (await histRoom(st, now))) h = await histAsk(env, st, m[1] + m[2], o, d, h, now, async (ok) => {
        if (ok) await safely(() => track.cost(st, m[1] + m[2], m[3], HIST_UNITS, 0));
        note(u, "past week of " + m[1] + m[2], ok ? HIST_UNITS : 0, now); await st.put("u:" + id, u);
      });
    }
    const lk = "log:" + k + ":" + o + d, L = (await st.get(lk)) || { L: [] };
    let ch = false;
    // the first early sign of each kind, as the app worked it out from the plane: kept so the log can say how early it was
    const e = body.early;
    if (e && e.w === "late") await safely(() => track.early(st, m[1] + m[2], m[3], now));
    if (e && (e.w === "late" || (e.w === "ahead" && [...(await st.list({ prefix: "lv:" }))].some(([, q]) => q.est && q.nm === m[1] + " " + m[2] && q.O.c === o && q.D.c === d))) && Number.isFinite(e.n) && Math.abs(e.n) < 600 && !L.L.some((x) => x.w === e.w)) { L.L = [...L.L, { t: now, w: e.w, a: Math.round(e.n), v: 2 }].slice(-LOG_MAX); ch = true; }
    // the second source's own departure estimate, when it moves away from the posted time
    // taken out: a "departure change" written after the flight had left, and an "ahead" or "behind" from before build 82, made while the plane was still climbing
    { const lf = await leftGate(st, m[1], m[2], m[3], o, d, 0), ok = L.L.filter((x) => !(x.w === "dep" && lf && x.t > lf && x.b > lf && x.b <= x.t + 2 * 60000) && !(x.w === "ahead" && !x.v)); if (ok.length !== L.L.length) { L.L = ok; ch = true; } }
    const fr = await st.get("fac:" + k), ff = fr && fr.v && fr.v.found ? fr.v.flight : null, fo = ff && !ff.out_a && ff.out_e ? Date.parse(ff.out_e) : 0;
    if (fo && L.dep && fo !== L.fa) { if (Math.abs(fo - L.dep) >= 180000) L.L = [...L.L, { t: fr.at || now, w: "dep2", a: L.dep, b: fo }].slice(-LOG_MAX); L.fa = fo; ch = true; }
    if (ch) { L.at = now; await st.put(lk, L); }
    return J({ ok: true, days: h.days || null, at: h.at || null, day: h.day || null, log: L.L.slice().sort((a, b) => b.t - a.t) });
  }
  if (p === "/push/sub" && req.method === "POST") {
    const ep = String(body.endpoint || "");
    if (!PUSH_OK.test(ep) || ep.length > 600) return J({ error: "push", message: "This phone's notification address was not accepted" }, 400);
    const known = (u.push || []).includes(ep), hk = await sha(ep), K = body.keys && typeof body.keys === "object" ? { p: String(body.keys.p256dh || ""), a: String(body.keys.auth || "") } : null;
    let kOk = false; try { kOk = !!K && ub64(K.p).length === 65 && ub64(K.p)[0] === 4 && ub64(K.a).length === 16; } catch (e) {}
    if (body.off) await st.delete("pk:" + hk); else if (kOk) await st.put("pk:" + hk, K);
    if (body.off || !known) u.push = (u.push || []).filter((x) => x !== ep);
    if (!body.off && !known) { u.push.push(ep); u.push = u.push.slice(-5); delete u.faa; }
    await st.put("u:" + id, u);
    return J({ ok: true, phones: u.push.length, alerts: alertsOn(u, id) });
  }
  if (p === "/push/test" && req.method === "POST") {
    if (!(u.push || []).length) return J({ error: "push", message: "Notifications are not turned on for this phone yet" }, 400);
    if (body.hello) await notify(st, u, "Travel Status is ready", isFol(u) ? "You will hear about " + (await ownerName(st, u.fol, "the trip", "\u2019s trip")) + " here." : "You will hear about your flights here.", now);
    else await notify(st, u, "Travel Status", "Test notification. Alerts are working on this phone.", now);
    await st.put("u:" + id, u);
    return J({ ok: true, id: (u.pushLast || {}).id || "", code: (u.pushLast || {}).code || 0, why: (u.pushLast || {}).why || "", phones: (u.push || []).length });
  }
  // did this phone report that the notification arrived?
  if (p === "/push/seen" && req.method === "POST") {
    const ep = String(body.endpoint || ""), nid = String(body.id || "");
    if (!nid || !(u.push || []).includes(ep)) return J({ ok: true, got: false });
    const h = await sha(ep), t = ((u.pushLast || {}).id === nid && u.pushLast.at) || 0;
    return J({ ok: true, got: !!t && !((await st.get("pm:" + h)) || []).some((m) => m.id === nid) && ((await st.get("pd:" + h)) || 0) >= t });
  }
  // an inbound flight number someone typed for a flight and day: shared with everyone tracking that flight
  if (p === "/fa/reg" && req.method === "POST") {
    if (!env.FA_KEY) return J({ ok: true, off: true, v: null });
    const k = String(body.k || ""), ident = String(body.ident || "").toUpperCase(), o = String(body.o || "").toUpperCase().slice(0, 3), dep = Number(body.dep) || 0;
    const m = /^([A-Z0-9]{2})(\d{1,4})_(\d{4}-\d\d-\d\d)$/.exec(k);
    if (!m || !/^[A-Z]{3}\d{1,4}$/.test(ident) || !dep) return J({ error: "path", message: "Unknown flight" }, 400);
    const tr = (await tripOf(st, id, u)) || {};
    const has = (L) => (L || []).some((f) => f.c + f.n === m[1] + m[2] && f.date === m[3]), inTrip = has(tr.flights), look = body.look === true;
    if (!inTrip && !has(tr.watch)) return J({ ok: true, v: null });
    let r = await st.get("fac:" + k);
    // a watched flight without a Refresh tap: hand over what someone else's look already found (costs nothing), start nothing
    if (!r && !inTrip && !look) return J({ ok: true, v: null });
    if (!r) { r = { ident, o, date: m[3], dep, cp: {}, v: null, nm: m[1] + " " + m[2] }; if (!inTrip) r.w = 1; await st.put("fac:" + k, r); }
    else if (Math.abs(r.dep - dep) > 60000 && Math.abs(r.dep - dep) < 12 * 3600000) { r.dep = dep; await st.put("fac:" + k, r); }
    if (inTrip && r.w) { delete r.w; await st.put("fac:" + k, r); }
    // Someone tapped Refresh and their main source shows the flight on time: one look at the second source, only from
    // 3 hours before the scheduled departure until 4 hours after it (a delayed flight keeps getting fresh times) and at most once per 30 minutes per flight (shared by everyone following it).
    // Counted against the same monthly, daily and per-minute limits as every other FlightAware call.
    const lv = /^MXY/.test(r.ident);   // Breeze: the main source has only its schedule, so the second source is followed until it reports the arrival
    if (look && now > r.dep - 3 * 3600000 && now < r.dep + (lv ? 10 : 4) * 3600000 && !(r.v && r.v.found && (lv ? r.v.flight.in_a : r.v.flight.out_a)) && now - Math.max(r.at || 0, r.lookAt || 0) > 30 * 60000) {
      r.lookAt = now; await st.put("fac:" + k, r);
      const x = await faFlight(st, env, now, r.ident, r.date, r.o, r.v && r.v.flight && r.v.flight.inbound);
      if (x.v && x.v.found) { r.v = x.v; r.at = now; await faFeed(st, k, x.v.flight, now); }
      r.last = x.stop ? "limit" : x.err != null ? "err " + x.err : x.v && !x.v.found ? "not found" : "ok";
      await st.put("fac:" + k, r);
      if (inTrip) await markSeen(st, id, m, now);   // this person tapped Refresh and is looking at it; the others are told
    }
    return J({ ok: true, v: r.v && r.v.found ? r.v.flight : null, at: r.at || null });
  }
  // The inbound plane's flight, when its departure time has passed, the main source still says "not departed" and the free
  // signal is refusing us: one look at the second source (a second one 15 minutes later only if it had really not left).
  // Trip flights only; counted against the same monthly, daily and per-minute limits as every other FlightAware call.
  if (p === "/fa/inb" && req.method === "POST") {
    if (!env.FA_KEY) return J({ ok: true, off: true, v: null });
    const k = String(body.k || ""), ident = String(body.ident || "").toUpperCase(), o = String(body.o || "").toUpperCase().slice(0, 3), out = Number(body.out) || 0;
    const m = /^([A-Z0-9]{2})(\d{1,4})_(\d{4}-\d\d-\d\d)$/.exec(k);
    if (!m || !/^[A-Z]{3}\d{1,4}$/.test(ident) || !out) return J({ error: "path", message: "Unknown flight" }, 400);
    const tr = (await tripOf(st, id, u)) || {};
    if (!(tr.flights || []).some((f) => f.c + f.n === m[1] + m[2] && f.date === m[3])) return J({ ok: true, v: null });
    const ck = "ifa:" + k + ":" + ident;
    let r = (await st.get(ck)) || { n: 0, at: 0, v: null, out };
    // the server's own look at this inbound flight comes first: no call
    for (const [, q] of await st.list({ prefix: "fl:" + k + ":" })) if (q.inb && q.inb.fv && csOf(q.inb.id) === ident && q.inb.fok > (r.v ? r.at : 0) && now - q.inb.fok < 45 * 60000) return J({ ok: true, v: q.inb.fv, n: r.n, at: q.inb.fok });
    const blind = ((await st.get("feedpause")) || 0) > now || !!(await st.get("feedbad")) || (FEEDN.cool.lol || 0) > now;
    if (!(r.v && r.v.out_a) && r.n < 2 && blind && now > out + 5 * 60000 && now < out + 6 * 3600000 && now - r.at > 15 * 60000) {
      r.n++; r.at = now; await st.put(ck, r);   // counted before asking, so a failure can never repeat the call
      const a = await faGet(st, env, now, "/flights/" + ident + "?max_pages=1", k);
      const f = a.j && (a.j.flights || []).filter((f) => (!o || (f.origin || {}).code_iata === o) && Math.abs(Date.parse(f.scheduled_out || f.scheduled_off || 0) - out) < 3 * 3600000)[0];
      if (f) { r.v = { out_a: f.actual_out || null, off_a: f.actual_off || null, in_e: f.estimated_in || f.estimated_on || null, in_a: f.actual_in || null, reg: f.registration || "", status: f.status || "" }; await st.put(ck, r); }
    }
    return J({ ok: true, v: r.v, n: r.n, at: r.at || null });
  }
  // The flights the plane still has to make before a trip flight ("Plane is N flights away"), asked of the second source only
  // when the app says the main source could not name them. Walks back from the inbound flight the second source has already
  // named: one call per earlier flight, two earlier flights at most (plus one call to re-read the inbound flight when its link
  // to the flight before it was not kept). Asked at most twice per trip flight, 45 minutes apart, and never once two or more
  // flights are known; the answer is kept with the flight, so everyone tracking it gets it without another call.
  // Trip flights only; counted against the same monthly, daily and per-minute limits as every other FlightAware call.
  if (p === "/fa/hops" && req.method === "POST") {
    if (!env.FA_KEY) return J({ ok: true, off: true, hops: null });
    const k = String(body.k || ""), m = /^([A-Z0-9]{2})(\d{1,4})_(\d{4}-\d\d-\d\d)$/.exec(k);
    if (!m) return J({ error: "path", message: "Unknown flight" }, 400);
    const tr = (await tripOf(st, id, u)) || {};
    if (!(tr.flights || []).some((f) => f.c + f.n === m[1] + m[2] && f.date === m[3])) return J({ ok: true, hops: null });
    let r = await st.get("fac:" + k);
    const F = r && r.v && r.v.found ? r.v.flight : null;
    if (!F) return J({ ok: true, hops: null });
    // where the walk back starts: the inbound flight the second source named, or else the one the app already knows
    const ident = String(body.ident || "").toUpperCase(), o = String(body.o || "").toUpperCase().slice(0, 3), out = Number(body.out) || 0;
    const named = /^[A-Z]{3}\d{1,4}$/.test(ident) && /^[A-Z]{3}$/.test(o) && out > r.dep - 18 * 3600000 && out < r.dep;
    const start = F.inbId || (named ? ident + ":" + o : "");
    if (r.hops && r.hops.start !== start && start) { r.hops = null; r.hopsN = 0; r.hopsAt = 0; }   // the plane's inbound flight changed: the old list is not the way to this flight any more
    if (!F.out_a && start && !(r.hops && r.hops.done) && (r.hopsN || 0) < 2 && now - (r.hopsAt || 0) > 45 * 60000 && now > r.dep - 16 * 3600000 && now < r.dep) {
      r.hopsN = (r.hopsN || 0) + 1; r.hopsAt = now; await st.put("fac:" + k, r);   // counted before asking, so a failure can never repeat the calls
      const list = [], inb = F.inbound || {}, nn = (t) => String(t || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
      let nx = "", stop = false, g = null;
      const read = async (path) => { const a = await faGet(st, env, now, path + "?max_pages=1", k); if (a.stop) stop = true; return (a.j && a.j.flights) || []; };
      if (F.inbId && inb.id === F.inbId && inb.hop && inb.nx != null) { list.push(inb.hop); nx = inb.nx; }
      else {
        if (F.inbId) g = (await read("/flights/" + encodeURIComponent(F.inbId)))[0] || null;
        else g = (await read("/flights/" + ident)).filter((f) => (f.origin || {}).code_iata === o && Math.abs(Date.parse(f.scheduled_out || f.scheduled_off || 0) - out) < 3 * 3600000)[0] || null;
        // a different plane than the one on the trip flight: not the way to it
        if (g && F.reg && g.registration && nn(F.reg) !== nn(g.registration)) g = null;
        if (g) { list.push(faHop(g)); nx = g.inbound_fa_flight_id || ""; }
      }
      // the inbound flight has already left: the plane is on its last flight before yours, nothing earlier is still to come
      if (list[0] && (list[0].out_a || list[0].in_a || list[0].cancelled)) nx = "";
      for (let back = 0; nx && back < 2 && !stop; back++) {
        g = (await read("/flights/" + encodeURIComponent(nx)))[0] || null; if (!g) break;
        const h = faHop(g);
        if (!h.out_s || !h.ident || Date.parse(h.out_s) < r.dep - 18 * 3600000 || h.to !== list[list.length - 1].from) break;
        list.push(h); nx = g.inbound_fa_flight_id || "";
        if (h.in_a) break;   // this one has landed, so nothing before it is still to come
      }
      const tries = r.hopsN;
      r = (await st.get("fac:" + k)) || r;   // re-read: the timer may have updated the flight while we were asking
      r.hopsN = tries; r.hopsAt = now;
      if (list.length && !(r.hops && r.hops.start === start && r.hops.list.length >= list.length)) r.hops = { at: now, start, list: list.reverse(), done: list.length > 1 };
      r.hopsLast = stop ? "limit" : list.length ? list.length + " found" : "none";
      await st.put("fac:" + k, r);
    }
    return J({ ok: true, hops: r.hops ? r.hops.list : null, at: r.hops ? r.hops.at : null });
  }
  if (p === "/tails") {
    const mine = async () => { const out = []; for (const [k, r] of await st.list({ prefix: "tl:" })) if ((r.subs || {})[id]) out.push({ reg: r.reg, air: r.air === undefined ? null : !!r.air, last: r.last || null, at: r.at || null }); return out; };
    if (req.method === "POST") {
      const want = [...new Set((Array.isArray(body.tails) ? body.tails : []).map((t) => String(t || "").toUpperCase().replace(/[^A-Z0-9-]/g, "")).filter((t) => /^[A-Z0-9-]{3,8}$/.test(t)))].slice(0, 3);
      for (const [k, r] of await st.list({ prefix: "tl:" })) if ((r.subs || {})[id] && !want.includes(r.reg)) { delete r.subs[id]; if (Object.keys(r.subs).length) await st.put(k, r); else await st.delete(k); }
      for (const reg of want) { const r = (await st.get("tl:" + reg)) || { reg, subs: {} }; r.subs[id] = 1; r.exp = now + 7 * 86400000; await st.put("tl:" + reg, r); }
      await safely(() => track.planes(st, id, u.name || "", want, now));
    }
    return J({ ok: true, tails: await mine() });
  }
  if (p === "/wifi") return wifiFor();
  if (p === "/wx") return wxFor();
  if (p === "/taf") return tafFor();
  if (p === "/near") { if (req.method !== "POST") return J({ error: "method" }, 405); const r = await near(st, id, body, now, day(now), () => ghStart(env, "nearby.yml")); return J(r.o, r.s); }
  if (p === "/sig") {
    const q = String(url.searchParams.get("p") || "");
    if (!/^(reg\/[A-Z0-9-]{3,8}|callsign\/[A-Z]{3}\d{1,4}[A-Z]?|point\/-?\d{1,3}(\.\d{1,5})?\/-?\d{1,3}(\.\d{1,5})?\/\d{1,3})$/.test(q)) return J({ error: "path", message: "Unknown lookup" }, 400);
    // a tail card asking about a watch that has ended (its plane landed, or 6 hours of silence): no lookup at all
    if (url.searchParams.get("w") && q.startsWith("reg/")) { const tw = await st.get("tl:" + q.slice(4)); if (tw && tw.done) return J({ ac: [], ended: tw.why || "landed" }); }
    const hit = SIG.get(q);
    if (hit && now - hit.at < 45000) return J(hit.v);
    let v = { ac: [] };
    try {
      if (u.sigDay !== day(now)) { u.sigDay = day(now); u.sigN = 0; }
      if (!owner && (u.sigN || 0) >= SIG_USER) return J({ error: "cap", message: "Daily limit reached. Try again tomorrow." }, 429);
      u.sigN = (u.sigN || 0) + 1; await st.put("u:" + id, u);
      const r = await sigFetch(q, 3, "app:" + String(u.name || (owner ? "Owner" : "?")).slice(0, 24));
      if (!r.ok) return J({ error: "feed", message: r.status === -1 ? "Saving today's lookups for departures and landings" : "Feed " + r.status }, 502);
      const j = r.j;
      v = { ac: (j.ac || []).slice(0, 400).map((a) => ({ r: a.r, flight: a.flight, lat: a.lat, lon: a.lon, alt_baro: a.alt_baro, gs: a.gs, t: a.t, seen_pos: a.seen_pos })) };
    } catch (e) { return J({ error: "feed", message: "Feed unreachable" }, 502); }
    if (SIG.size > 200) SIG.clear();
    SIG.set(q, { at: now, v });
    return J(v);
  }
  if (p === "/inb") {
    const k = String(req.method === "POST" ? body.k : url.searchParams.get("k") || "");
    if (!/^[A-Z0-9]{2,3}\d{1,4}_\d{4}-\d\d-\d\d$/.test(k)) return J({ error: "path", message: "Unknown flight" }, 400);
    let rec = await st.get("inb:" + k);
    if (rec && now - rec.at > 4 * 86400000) { await st.delete("inb:" + k); rec = null; }
    if (req.method === "POST") {
      const num = String(body.num || "");
      if (!num) { if (rec && rec.by === id && rec.num) await st.put("inb:" + k, { num: "", was: rec.num, by: id, name: rec.name || "", at: now }); return J({ ok: true }); }
      if (!/^\d{1,4}$/.test(num)) return J({ error: "path", message: "Flight numbers are digits only" }, 400);
      // what any app has learned about this inbound flight (left, landed, tail, gate): kept so everyone else gets it for free
      const S = body.st && typeof body.st === "object" ? body.st : null, stc = {};
      if (S) {
        for (const f of ["out_a", "in_a", "in_e"]) if (typeof S[f] === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(S[f])) stc[f] = S[f];
        if (typeof S.reg === "string" && /^[A-Za-z0-9-]{3,8}$/.test(S.reg)) stc.reg = S.reg.toUpperCase();
        if (typeof S.gate_d === "string" && S.gate_d.length <= 6) stc.gate_d = S.gate_d.replace(/[^A-Za-z0-9 ]/g, "");
      }
      if (rec && rec.num === num) { if (Object.keys(stc).length) { rec.st = { ...(rec.st || {}), ...stc }; await st.put("inb:" + k, rec); } return J({ ok: true }); }
      if (body.stOnly) return J({ ok: true });
      const was = rec ? (rec.num && rec.num !== num ? rec.num : rec.was && rec.was !== num ? rec.was : "") : "";
      await st.put("inb:" + k, { num, by: id, name: String(u.name || "").slice(0, 24), at: now, ...(was ? { was } : {}), ...(Object.keys(stc).length ? { st: stc } : {}) });
      return J({ ok: true });
    }
    return J(rec ? { ok: true, num: rec.num, name: rec.name || "", mine: rec.by === id, was: rec.was || "", at: rec.at, st: rec.st || null } : { ok: true, num: "" });
  }
  if (p === "/live" && req.method === "POST") {
    let reg = String(body.reg || "").toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 8), tail = null;
    const num = (v) => (Number.isFinite(+v) ? +v : null);
    const ap = (c, la, lo, off) => ({ c: String(c || "").slice(0, 3), lat: num(la), lon: num(lo), off: num(off) || 0 });
    const O = ap(body.o, body.olat, body.olon, body.ooff), D = ap(body.d, body.dlat, body.dlon, body.doff), dep = num(body.dep), arr = num(body.arr);
    if (O.lat == null || O.lon == null || D.lat == null || D.lon == null || !dep) return J({ error: "live", message: "Not enough to follow this plane" }, 400);
    if (reg.length < 3) {
      // no tail number yet: the app names the inbound flight instead
      const ics = String(body.ics || "").toUpperCase(), cs0 = String(body.cs || "").toUpperCase(), nm0 = String(body.nm || "").slice(0, 10);
      if (!/^[A-Z]{3}\d{1,4}$/.test(ics)) return J({ error: "live", message: "Not enough to follow this plane" }, 400);
      const wk = nm0.replace(/[^A-Z0-9]/gi, "") + ":" + O.c + D.c + ":" + ics;
      const done = await st.get("twr:" + wk);
      if (done && Math.abs(done.dep - dep) < 6 * 3600000) { reg = done.reg; tail = done.reg; }
      else {
        const w = (await st.get("tw:" + wk)) || { subs: {} };
        Object.assign(w, { ics, O, D, dep, arr: arr || dep + 3 * 3600000, nm: nm0, idep: num(body.idep) || now, ilat: num(body.ilat), ilon: num(body.ilon) });
        if (/^[A-Z]{3}\d{1,4}$/.test(cs0)) w.cs = cs0;
        if (Object.keys(w.subs).length < 20) w.subs[id] = 1;
        await st.put("tw:" + wk, w);
        return J({ ok: true, pending: true, ev: {}, last: null, miss: 0, now });
      }
    }
    let k = "lv:" + reg + ":" + O.c + D.c, swap = null;
    { const sp = await st.get("lvs:" + k.slice(3)); if (sp && Math.abs(sp.dep - dep) < 6 * 3600000) { swap = { reg: sp.reg, was: sp.was }; k = "lv:" + sp.reg + ":" + O.c + D.c; } else if (sp && now > sp.exp) await st.delete("lvs:" + k.slice(3)); }
    let rec = await st.get(k);
    if (!rec || Math.abs(rec.dep - dep) > 6 * 3600000) rec = { reg, O, D, dep, arr: arr || dep + 3 * 3600000, nm: String(body.nm || "").slice(0, 10), subs: {}, ev: {}, st: {}, last: null };
    if (swap) rec.reg = swap.reg;
    { const cs = String(body.cs || "").toUpperCase(); if (/^[A-Z]{3}\d{1,4}$/.test(cs)) rec.cs = cs; }
    rec.regAt = now; rec.dep = dep; if (arr) rec.arr = arr; rec.fromH = body.from === 2 ? 2 : 5;
    rec.exp = Math.max(rec.arr, now) + 4 * 3600000;
    if (!rec.subs[id]) { if (Object.keys(rec.subs).length < 20) rec.subs[id] = 1; }
    if (liveDue(rec, now) && !rec.polled && !(((await st.get("feedpause")) || 0) > now)) { const fresh = await livePoll(st, rec, now, 2); if (fresh.length) await safely(() => track.plane(st, rec, fresh, now)); }   // only the first look; after that the relay's own schedule decides, however many apps are open
    { const cur = await st.get(k); if (cur && cur.ev) rec.ev = { ...cur.ev, ...rec.ev }; }   // an event written meanwhile by the scheduled check is kept
    await st.put(k, rec);
    return J({ ok: true, reg: rec.reg, swap, tail, ev: rec.ev, last: rec.last, est: rec.est || null, miss: rec.miss || 0, feedErr: rec.feedErr === undefined ? null : rec.feedErr, now });
  }
  if (p === "/trip") {
    if (req.method === "GET" && isFol(u)) await safely(() => track.follower(st, u.fol, u.name));
    if (req.method === "GET") return J({ ok: true, watch: [], ...((await tripOf(st, id, u)) || { flights: [], trip: null, ts: 0 }) });
    if (isFol(u)) return J({ error: "follow", message: "You are following this trip. Only its traveler can change it." }, 403);
    const fl = Array.isArray(body.flights) ? body.flights.slice(0, 8) : [];
    const clean = fl.map((f) => ({ c: String(f.c || "").slice(0, 3), n: String(f.n || "").slice(0, 4), o: String(f.o || "").slice(0, 3), d: String(f.d || "").slice(0, 3), date: String(f.date || "").slice(0, 10), dep: String(f.dep || "").slice(0, 30), arr: String(f.arr || "").slice(0, 30), ...(/^\d{1,4}$/.test(String(f.inb || "")) ? { inb: String(f.inb) } : {}) }));
    const t = body.trip && typeof body.trip === "object" ? { o: String(body.trip.o || "").slice(0, 3), d: String(body.trip.d || "").slice(0, 3), date: String(body.trip.date || "").slice(0, 10), auto: !!body.trip.auto } : null;
    const cl = (f) => ({ c: String(f.c || "").slice(0, 3), n: String(f.n || "").slice(0, 4), o: String(f.o || "").slice(0, 3), d: String(f.d || "").slice(0, 3), date: String(f.date || "").slice(0, 10), dep: String(f.dep || "").slice(0, 30), arr: String(f.arr || "").slice(0, 30) });
    const rec = { flights: clean, trip: clean.length ? t : null, watch: (Array.isArray(body.watch) ? body.watch.slice(0, 8) : []).map(cl), ts: Number(body.ts) || now };
    await st.put("t:" + id, rec);
    await safely(async () => track.trip(st, id, u.name || "", rec.flights, rec.watch, now, []));
    if (clean.length) { note(u, "trip " + clean.map((f) => f.c + f.n).join(", "), 0, now); await st.put("u:" + id, u); }
    return J({ ok: true, ts: rec.ts });
  }
  // the trip report of the flights on this person's own trip: only what was already written down, never a lookup
  if (p === "/report" && req.method === "POST") {
    if (isFol(u)) return J({ error: "follow", message: "The trip report is for the traveler" }, 403);
    const want = (Array.isArray(body.flights) ? body.flights.slice(0, 8) : []).map(String), tr = (await st.get("t:" + id)) || {};
    return J(await reportOf(st, id, (tr.flights || []).filter((f) => want.includes(fk(f))).sort((a, b) => ((a.dep || a.date) < (b.dep || b.date) ? -1 : 1)), now));
  }
  if (p === "/share" && req.method === "POST") {
    if (!owner && !body.off) return J({ error: "share", message: "Sharing a trip is limited to the owner for now" }, 403);
    if (body.off) { if (u.share) await st.delete("s:" + u.share); delete u.share; await st.put("u:" + id, u); return J({ ok: true, off: true }); }
    if (!u.share) { u.share = crypto.randomUUID().replace(/-/g, "").slice(0, 20); await st.put("s:" + u.share, id); await st.put("u:" + id, u); }
    return J({ ok: true, token: u.share, link: APP + "?f=" + u.share });
  }
  // owner only below
  if (!p.startsWith("/admin/")) return J({ error: "notfound" }, 404);
  if (!owner) return J({ error: "code", message: "Owner code needed" }, 401);
  // owner-only test: what FlightAware says about one flight, to compare with the current source
  if (p === "/admin/fa") {
    if (!env.FA_KEY) return J({ error: "fa", message: "FlightAware key is not set in the relay" }, 400);
    const ident = String(url.searchParams.get("ident") || "").toUpperCase(), date = String(url.searchParams.get("date") || ""), from = String(url.searchParams.get("o") || "").toUpperCase();
    if (!/^[A-Z]{3}\d{1,4}$/.test(ident) || !/^\d{4}-\d\d-\d\d$/.test(date)) return J({ error: "path", message: "Flight number and day needed" }, 400);
    const ck = ident + "|" + date + "|" + from, hit = FAMEM.get(ck);
    if (hit && now - hit.at < 120000) return J({ ...hit.v, budget: faPub(await faBudget(st, env, now)), cached: true });
    const x = await faFlight(st, env, now, ident, date, from, null);
    if (x.stop) return J({ error: "falimit", message: "FlightAware free allowance for this month is used up ($" + x.b.spent.toFixed(2) + " of $" + FA_LIMIT.toFixed(2) + "). Nothing more is asked until next month.", budget: faPub(x.b) }, 429);
    if (!x.v) return J({ error: "fa", message: "FlightAware answered " + x.err, budget: faPub(x.b) }, 502);
    if (!x.v.found) return J({ ok: true, found: false, budget: faPub(x.b) });
    const v = x.v;
    if (FAMEM.size > 50) FAMEM.clear();
    FAMEM.set(ck, { at: now, v });
    return J({ ...v, budget: faPub(await faBudget(st, env, now)) });
  }
  if (p === "/admin/tracked") return J(await listAll(st, now, String(url.searchParams.get("before") || "")));
  if (p === "/admin/report") { const v = await reportFor(st, url.searchParams.get("id") || "", now); return v ? J(v) : J({ error: "path", message: "This trip is not in the list" }, 404); }
  if (p === "/admin/people") {
    await st.put("u:owner", u);
    const m = await st.list({ prefix: "u:" });
    const out = [];
    // mark each looked-up flight: T = on that person's trip, W = watched, I = the inbound flight someone typed for a trip flight
    const tagsOf = async (pid) => {
      const tr = (await st.get("t:" + pid)) || {}, T = {};
      for (const f of tr.watch || []) T[f.c + f.n] = "W";
      for (const f of tr.flights || []) {
        T[f.c + f.n] = "T";
        const ib = await st.get("inb:" + f.c + f.n + "_" + f.date);
        if (ib && ib.num && !T[f.c + ib.num]) T[f.c + ib.num] = "I";
      }
      return T;
    };
    for (const [k, v] of m) { const T = (v.acts || []).some((a) => /^checked /.test(a.a)) ? await tagsOf(k.slice(2)) : {}; v.acts = (v.acts || []).map((a) => { const g = /^checked (\S+)/.exec(a.a), tag = g && T[g[1]]; return tag ? { ...a, tag } : a; }); }
    for (const [k, v] of m) out.push({ id: k.slice(2), name: v.name, owner: !!v.owner, blocked: !!v.blocked, blockedAt: v.blockedAt || null, made: v.made, opened: v.opened || null, last: v.last || null, units: v.day === day(now) ? v.units || 0 : 0, cap: capOf(v), role: isFol(v) ? "follower" : "traveler", lvl: v.lvl || null, alerts: alertsOn(v, k.slice(2)), phones: (v.push || []).length, got: Math.max(0, ...(await Promise.all((v.push || []).map(async (e) => (await st.get("pd:" + (await sha(e)))) || 0)))) || null, sent: (await unseen(st, v, now)) || null, acts: v.acts || [] });
    out.sort((a, b) => (b.owner - a.owner) || ((b.last || 0) - (a.last || 0)));
    const tt = (await st.get("tot")) || { calls: 0, units: 0, day: "", dcalls: 0, dunits: 0, since: now };
    const td = tt.day === day(now);
    const nr = await nearInfo(st, day(now));   // Nearby scans: a count only, never a place
    return J({ ok: true, people: out, tracked: (await st.get("hyn")) || 0, near: { used: nr.today, limit: nr.limit }, cap: DAY_CAP, total: { calls: tt.calls, units: tt.units, todayCalls: td ? tt.dcalls : 0, todayUnits: td ? tt.dunits : 0, since: tt.since, monthUnits: await monthUsed(st, now), monthCap: MONTH_UNITS }, fa: env.FA_KEY ? faPub((await st.get("fa")) || { month: faMonth(now) }) : null, sig: await (async () => { const fb = (await st.get("feedbad")) || null, used = FEEDN.day === day(now) ? (FEEDN.n.lol || 0) : 0; return { since: fb ? fb.since : 0, last: fb ? fb.last : 0, stale: !fb || now - (fb.last || 0) > 30 * 60000, used, budget: FEEDS[0].budget || 480, by: FEEDN.day === day(now) ? FEEDN.by : {} }; })() });
  }
  if (req.method !== "POST") return J({ error: "notfound" }, 404);
  if (p === "/admin/invite") {
    const n = String(body.name || "").replace(/[<>]/g, "").trim().slice(0, 30);
    if (!n) return J({ error: "name", message: "Name is needed" }, 400);
    if ((await st.list({ prefix: "u:" })).size >= 50) return J({ error: "full", message: "Too many people. Remove someone first." }, 400);
    const nid = crypto.randomUUID().replace(/-/g, "").slice(0, 20);
    const fol = body.role === "follower", lv = LVL.includes(body.lvl) ? body.lvl : "important";
    await st.put("u:" + nid, { name: n, made: now, alerts: true, ...(fol ? { role: "f", fol: "owner", lvl: lv } : {}) });
    return J({ ok: true, id: nid, name: n, link: APP + "?i=" + nid });
  }
  if (p === "/admin/role") {
    const tid = String(body.id || ""), t = tid !== "owner" && (await st.get("u:" + tid));
    if (!t || !["traveler", "follower"].includes(body.role)) return J({ error: "missing", message: "Person not found" }, 404);
    if (body.role === "follower") { t.role = "f"; t.fol = "owner"; t.lvl = LVL.includes(body.lvl) ? body.lvl : t.lvl || "important"; await st.delete("a:" + tid); } else { delete t.role; delete t.fol; delete t.lvl; await st.delete("a:" + tid); }
    await st.put("u:" + tid, t);
    return J({ ok: true, role: body.role, lvl: t.lvl || null });
  }
  if (p === "/admin/alerts") {
    const tid = String(body.id || "");
    const t = tid === "owner" ? u : await st.get("u:" + tid);
    if (!t) return J({ error: "missing", message: "Person not found" }, 404);
    t.alerts = !!body.on;
    await st.put("u:" + tid, t);
    return J({ ok: true, alerts: t.alerts });
  }
  if (p === "/admin/cap") {
    const t = await st.get("u:" + String(body.id || ""));
    if (!t || body.id === "owner") return J({ error: "missing", message: "Person not found" }, 404);
    const c = Math.round(Number(body.cap));
    if (!Number.isFinite(c) || c < 0 || c > 5000) return J({ error: "cap", message: "Limit must be between 0 and 5000" }, 400);
    t.cap = c;
    await st.put("u:" + body.id, t);
    return J({ ok: true, cap: c });
  }
  if (p === "/admin/block" || p === "/admin/remove") {
    const tid = String(body.id || "");
    if (tid === "owner") return J({ error: "owner", message: "The owner cannot be blocked" }, 400);
    const t = await st.get("u:" + tid);
    if (!t) return J({ error: "missing", message: "Person not found" }, 404);
    if (p === "/admin/remove") { await st.delete("u:" + tid); return J({ ok: true }); }
    t.blocked = !!body.blocked;
    t.blockedAt = t.blocked ? now : null;
    await st.put("u:" + tid, t);
    return J({ ok: true, blocked: t.blocked });
  }
  return J({ error: "notfound" }, 404);
}
