// Travel Status relay. Holds the flight data key and the owner code as secrets
// (FLIGHT_KEY, OWNER_CODE) set in the Cloudflare dashboard. Nothing secret lives in this file.
const APP = "https://eyalnpd.github.io/Travel/airport-status/";
const ORIGINS = ["https://eyalnpd.github.io"];
const UP = "https://prod.api.market/api/v1/aedbx/aerodatabox";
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
    "Access-Control-Expose-Headers": "x-updated,x-cache",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Max-Age": "86400",
  };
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
function note(u, a, units, now) {
  const d = day(now);
  if (u.day !== d) { u.day = d; u.units = 0; }
  u.units = (u.units || 0) + units;
  u.last = now;
  u.opened = u.opened || now;
  const top = u.acts && u.acts[0];
  if (top && top.a === a && now - top.t < 600000) top.t = now;
  else u.acts = [{ t: now, a }, ...(u.acts || [])].slice(0, 5);
}

// short shared memory of lookups: the same flight asked twice costs units once
const MEM = new Map();
function cget(k, ttl) { const e = MEM.get(k); return e && Date.now() - e.t < ttl * 1000 ? e : null; }
function cset(k, v) { if (MEM.size > 300) { const old = [...MEM].sort((a, b) => a[1].t - b[1].t).slice(0, 100); old.forEach(([x]) => MEM.delete(x)); } MEM.set(k, { ...v, t: Date.now() }); }
function ttl(p) { return p.startsWith("/airports/") ? 86400 : p.startsWith("/flights/airports/") ? 600 : 120; }
const FAA = { events: "https://nasstatus.faa.gov/api/airport-events", ops: "https://nasstatus.faa.gov/api/operations-plan" };
async function faaPull(st, which) {
  try {
    const r = await fetch(FAA[which], { headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" } });
    const t = await r.text();
    await st.put("faadbg:" + which, { at: Date.now(), status: r.status, len: t.length, head: t.slice(0, 40) });
    if (r.ok && /^[\[{]/.test(t.trim()) && t.length < 1500000) { const v = { body: t, at: Date.now() }; MEM.set("faa:" + which, { ...v, t: Date.now() }); await st.put("faa:" + which, v); return true; }
  } catch (e) { try { await st.put("faadbg:" + which, { at: Date.now(), status: 0, err: String(e).slice(0, 120) }); } catch (x) {} }
  return false;
}
const utc = (o) => { const u = o && o.utc; if (!u) return null; const d = Date.parse(u.trim().replace(" ", "T")); return isNaN(d) ? null : d; };
function summarize(list, o) {
  let L = (Array.isArray(list) ? list : []).filter((f) => !f.isCargo);
  const m = L.filter((f) => !o || (f.departure && f.departure.airport && f.departure.airport.iata === o));
  if (m.length) L = m;
  const f = L[0];
  if (!f) return { none: true };
  const a = f.arrival || {}, sch = utc(a.scheduledTime), act = utc(a.runwayTime) || utc(a.revisedTime);
  const cancelled = /cancel/i.test(f.status || "");
  return { cancelled, delay: !cancelled && sch && act ? Math.round((act - sch) / 60000) : null, status: f.status || "" };
}
async function addTotal(st, now, c, ok) {
  const tt = (await st.get("tot")) || { calls: 0, units: 0, day: "", dcalls: 0, dunits: 0, since: now };
  if (tt.day !== day(now)) { tt.day = day(now); tt.dcalls = 0; tt.dunits = 0; }
  tt.calls++; tt.dcalls++;
  if (ok) { tt.units += c; tt.dunits += c; }
  await st.put("tot", tt);
}

export async function handle(req, env, st) {
  const H = cors(req);
  const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...H, "content-type": "application/json", "cache-control": "no-store" } });
  const url = new URL(req.url);
  const p = url.pathname;
  const now = Date.now();
  if (p === "/") return J({ ok: true, service: "travel-relay", build: 7, ownerCodeSet: !!env.OWNER_CODE, flightKeySet: !!env.FLIGHT_KEY, faaEvents: (await st.get("faadbg:events")) || null, faaOps: (await st.get("faadbg:ops")) || null });
  if (p === "/cron") {
    if (!env.OWNER_CODE || req.headers.get("x-internal") !== env.OWNER_CODE) return J({ error: "notfound" }, 404);
    await faaPull(st, "events");
    const o = MEM.get("faa:ops");
    if (!o || now - o.at > 600000) await faaPull(st, "ops");
    return J({ ok: true });
  }
  if (p === "/faa/events" || p === "/faa/ops") {
    const k = "faa:" + p.slice(5);
    let v = MEM.get(k) || (await st.get(k));
    if (!v || now - v.at > 900000) return J({ error: "stale", message: "No fresh FAA data" }, 503);
    return new Response(v.body, { headers: { ...H, "content-type": "application/json", "cache-control": "no-store", "x-updated": String(v.at) } });
  }
  if (!env.OWNER_CODE || !env.FLIGHT_KEY) return J({ error: "setup", message: "Relay is not set up yet" }, 503);

  // someone following a shared trip: can read that trip and its flights, nothing else
  const ft = (req.headers.get("x-follow") || "").trim();
  if (ft) {
    if (!/^[a-f0-9]{20}$/.test(ft)) return J({ error: "follow", message: "This trip link is not valid" }, 401);
    const sid = await st.get("s:" + ft);
    const su = sid && (await st.get("u:" + sid));
    if (!su || su.blocked || su.share !== ft) return J({ error: "follow", message: "This trip is no longer shared" }, 401);
    const tr = (await st.get("t:" + sid)) || { flights: [], trip: null, ts: 0 };
    if (p === "/follow") return J({ ok: true, name: su.name, flights: tr.flights || [], trip: tr.trip || null, ts: tr.ts || 0 });
    const m = /^\/adb\/flights\/number\/([A-Z0-9]+)\/(\d{4}-\d\d-\d\d)$/.exec(p);
    if (!m || req.method !== "GET" || !(tr.flights || []).some((f) => f.c + f.n === m[1] && f.date === m[2])) return J({ error: "path", message: "Not part of this trip" }, 400);
    const path = p.slice(4), ck = path + url.search;
    let c = cget(ck, 300);
    if (!c) {
      const r = await fetch(UP + path + url.search, { headers: { "x-api-market-key": env.FLIGHT_KEY, accept: "application/json" } });
      c = { status: r.status, body: await r.text(), ct: r.headers.get("content-type") || "application/json" };
      if (r.ok || r.status === 204 || r.status === 404) cset(ck, c);
      note(su, "followers checked " + m[1], r.ok ? 2 : 0, now);
      await st.put("u:" + sid, su);
      await addTotal(st, now, 2, r.ok);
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
    return J({ ok: true, name: u.name, owner, units: u.units || 0, cap: capOf(u) });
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
    if (!OK_PATH.test(path) || path.includes("..")) return J({ error: "path", message: "Not allowed" }, 400);
    const c = cost(path);
    if (u.day === day(now) && !owner && (u.units || 0) + c > capOf(u)) return J({ error: "cap", message: "Daily limit reached. Try again tomorrow." }, 429);
    const ck = path + url.search, hit = cget(ck, ttl(path));
    if (hit) {
      note(u, what(path), 0, now);
      await st.put("u:" + id, u);
      return new Response(hit.status === 204 ? null : hit.body, { status: hit.status, headers: { ...H, "content-type": hit.ct, "cache-control": "no-store", "x-cache": "hit" } });
    }
    const r = await fetch(UP + path + url.search, { headers: { "x-api-market-key": env.FLIGHT_KEY, accept: "application/json" } });
    const txt = await r.text();
    const ct = r.headers.get("content-type") || "application/json";
    if (r.ok || r.status === 204 || r.status === 404) cset(ck, { status: r.status, body: txt, ct });
    note(u, what(path), r.ok ? c : 0, now);
    await st.put("u:" + id, u);
    await addTotal(st, now, c, r.ok);
    return new Response(r.status === 204 ? null : txt, { status: r.status, headers: { ...H, "content-type": ct, "cache-control": "no-store" } });
  }
  if (p === "/trip") {
    if (req.method === "GET") return J({ ok: true, ...((await st.get("t:" + id)) || { flights: [], trip: null, ts: 0 }) });
    const fl = Array.isArray(body.flights) ? body.flights.slice(0, 8) : [];
    const clean = fl.map((f) => ({ c: String(f.c || "").slice(0, 3), n: String(f.n || "").slice(0, 4), o: String(f.o || "").slice(0, 3), d: String(f.d || "").slice(0, 3), date: String(f.date || "").slice(0, 10), dep: String(f.dep || "").slice(0, 30), arr: String(f.arr || "").slice(0, 30) }));
    const t = body.trip && typeof body.trip === "object" ? { o: String(body.trip.o || "").slice(0, 3), d: String(body.trip.d || "").slice(0, 3), date: String(body.trip.date || "").slice(0, 10), auto: !!body.trip.auto } : null;
    const rec = { flights: clean, trip: clean.length ? t : null, ts: Number(body.ts) || now };
    await st.put("t:" + id, rec);
    if (clean.length) { note(u, "trip " + clean.map((f) => f.c + f.n).join(", "), 0, now); await st.put("u:" + id, u); }
    return J({ ok: true, ts: rec.ts });
  }
  if (p === "/share" && req.method === "POST") {
    if (body.off) { if (u.share) await st.delete("s:" + u.share); delete u.share; await st.put("u:" + id, u); return J({ ok: true, off: true }); }
    if (!u.share) { u.share = crypto.randomUUID().replace(/-/g, "").slice(0, 20); await st.put("s:" + u.share, id); await st.put("u:" + id, u); }
    return J({ ok: true, token: u.share, link: APP + "?f=" + u.share });
  }
  const hm = /^\/hist\/([A-Z0-9]{3,7})$/.exec(p);
  if (hm && req.method === "GET") {
    const X = hm[1], o = (url.searchParams.get("o") || "").toUpperCase().slice(0, 3), out = [];
    for (let i = 1; i <= 5; i++) {
      const d = day(now - i * 86400000), k = "h:" + X + ":" + o + ":" + d;
      let v = await st.get(k);
      if (!v) {
        if (!owner && u.day === day(now) && (u.units || 0) + 2 > capOf(u)) break;
        if (out.some((x) => x.fresh)) await new Promise((z) => setTimeout(z, 1200));
        const r = await fetch(UP + "/flights/number/" + X + "/" + d, { headers: { "x-api-market-key": env.FLIGHT_KEY, accept: "application/json" } });
        if (!r.ok && r.status !== 204 && r.status !== 404) { await addTotal(st, now, 2, false); break; }
        let j = [];
        try { j = r.status === 200 ? JSON.parse(await r.text()) : []; } catch (e) {}
        v = summarize(j, o);
        await st.put(k, v);
        note(u, "track record " + X, 2, now);
        await addTotal(st, now, 2, true);
        out.push({ date: d, ...v, fresh: true });
        continue;
      }
      out.push({ date: d, ...v });
    }
    await st.put("u:" + id, u);
    return J({ ok: true, flight: X, days: out.map(({ fresh, ...x }) => x) });
  }

  // owner only below
  if (!p.startsWith("/admin/")) return J({ error: "notfound" }, 404);
  if (!owner) return J({ error: "code", message: "Owner code needed" }, 401);
  if (p === "/admin/people") {
    await st.put("u:owner", u);
    const m = await st.list({ prefix: "u:" });
    const out = [];
    for (const [k, v] of m) out.push({ id: k.slice(2), name: v.name, owner: !!v.owner, blocked: !!v.blocked, blockedAt: v.blockedAt || null, made: v.made, opened: v.opened || null, last: v.last || null, units: v.day === day(now) ? v.units || 0 : 0, cap: capOf(v), acts: v.acts || [] });
    out.sort((a, b) => (b.owner - a.owner) || ((b.last || 0) - (a.last || 0)));
    const tt = (await st.get("tot")) || { calls: 0, units: 0, day: "", dcalls: 0, dunits: 0, since: now };
    const td = tt.day === day(now);
    return J({ ok: true, people: out, cap: DAY_CAP, total: { calls: tt.calls, units: tt.units, todayCalls: td ? tt.dcalls : 0, todayUnits: td ? tt.dunits : 0, since: tt.since } });
  }
  if (req.method !== "POST") return J({ error: "notfound" }, 404);
  if (p === "/admin/invite") {
    const n = String(body.name || "").replace(/[<>]/g, "").trim().slice(0, 30);
    if (!n) return J({ error: "name", message: "Name is needed" }, 400);
    if ((await st.list({ prefix: "u:" })).size >= 50) return J({ error: "full", message: "Too many people. Remove someone first." }, 400);
    const nid = crypto.randomUUID().replace(/-/g, "").slice(0, 20);
    await st.put("u:" + nid, { name: n, made: now });
    return J({ ok: true, id: nid, name: n, link: APP + "?i=" + nid });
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
