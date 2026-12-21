// Travel Status relay. Holds the flight data key and the owner code as secrets
// (FLIGHT_KEY, OWNER_CODE) set in the Cloudflare dashboard. Nothing secret lives in this file.
const APP = "https://eyalnpd.github.io/Travel/airport-status/";
const ORIGINS = ["https://eyalnpd.github.io"];
const UP = "https://prod.api.market/api/v1/aedbx/aerodatabox";
const DAY_CAP = 80; // flight data units one person may use per day
const OK_PATH = /^\/(flights\/(number|reg|airports\/iata)|airports\/iata)\/[A-Za-z0-9\-\/:.]+$/;

export function cors(req) {
  const o = req.headers.get("Origin") || "";
  const ok = ORIGINS.includes(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);
  return {
    "Access-Control-Allow-Origin": ok ? o : ORIGINS[0],
    Vary: "Origin",
    "Access-Control-Allow-Headers": "content-type,x-user,x-owner",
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

export async function handle(req, env, st) {
  const H = cors(req);
  const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...H, "content-type": "application/json", "cache-control": "no-store" } });
  const url = new URL(req.url);
  const p = url.pathname;
  const now = Date.now();
  if (p === "/") return J({ ok: true, service: "travel-relay", build: 4, ownerCodeSet: !!env.OWNER_CODE, flightKeySet: !!env.FLIGHT_KEY });
  if (!env.OWNER_CODE || !env.FLIGHT_KEY) return J({ error: "setup", message: "Relay is not set up yet" }, 503);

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
    return J({ ok: true, name: u.name, owner, units: u.units || 0, cap: DAY_CAP });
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
    if (u.day === day(now) && !owner && (u.units || 0) + c > DAY_CAP) return J({ error: "cap", message: "Daily limit reached. Try again tomorrow." }, 429);
    const r = await fetch(UP + path + url.search, { headers: { "x-api-market-key": env.FLIGHT_KEY, accept: "application/json" } });
    const txt = await r.text();
    note(u, what(path), r.ok ? c : 0, now);
    await st.put("u:" + id, u);
    const tt = (await st.get("tot")) || { calls: 0, units: 0, day: "", dcalls: 0, dunits: 0, since: now };
    if (tt.day !== day(now)) { tt.day = day(now); tt.dcalls = 0; tt.dunits = 0; }
    tt.calls++; tt.dcalls++;
    if (r.ok) { tt.units += c; tt.dunits += c; }
    await st.put("tot", tt);
    return new Response(txt, { status: r.status, headers: { ...H, "content-type": r.headers.get("content-type") || "application/json", "cache-control": "no-store" } });
  }

  // owner only below
  if (!p.startsWith("/admin/")) return J({ error: "notfound" }, 404);
  if (!owner) return J({ error: "code", message: "Owner code needed" }, 401);
  if (p === "/admin/people") {
    await st.put("u:owner", u);
    const m = await st.list({ prefix: "u:" });
    const out = [];
    for (const [k, v] of m) out.push({ id: k.slice(2), name: v.name, owner: !!v.owner, blocked: !!v.blocked, blockedAt: v.blockedAt || null, made: v.made, opened: v.opened || null, last: v.last || null, units: v.day === day(now) ? v.units || 0 : 0, acts: v.acts || [] });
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
