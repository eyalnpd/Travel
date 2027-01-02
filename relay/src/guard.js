// Keeps this relay far inside Cloudflare's free daily limit (100,000 Durable Object requests, reset at 00:00 UTC, shared by everything
// on the account). Runs in the Worker, in front of the store, so what it turns away costs nothing from that limit.
// A refusal carries no cross-site permission on purpose: a phone then takes the server as unreachable and marks its data Old.
export const DAY_MAX = 50000;      // past this, phones are refused until the reset; the timer, the plane signal and notices go on
const BURST = 150, PER_MIN = 20;   // one caller: a burst when the app opens, then a steady pace
const HOLD = { "/": 15000, "/faa/events": 30000, "/faa/ops": 60000 };   // public answers, the same for everyone; they carry their own time
const PATHS = /^\/(|faa\/(events|ops)|feed|feed\/want|near|near\/(want|put)|push\/(key|next|sub|test|seen)|follow|wifi|wx|taf|me|fares|fares\/[a-z]+|level|join|hist|fa\/(reg|inb|hops)|tails|sig|inb|live|trip|report|share|admin\/[a-z]+|adb\/.+|wh\/.+)$/;
const KEEP_ON = /^\/(feed|feed\/want|near\/(want|put)|push\/next|wh\/.+)$/;
const utc = (now) => new Date(now).toISOString().slice(0, 10);

// how the app says it was opened (new, reload, back; Home Screen or browser; phone or computer): a fixed list, never a name
const howOf = (req) => { const q = new URL(req.url).searchParams, h = q.get("how") || "", w = q.get("why") || ""; if (/^(new|reload|back)(-update)?-(home|browser)-(phone|computer)-(first|nostore|cut|hide|update)-(none|fast|short|long)(-(hidden|front|behind)-(framed|opened|linked|direct)-(nosize|narrow|wide)-(used|fresh)(-s[0-3]-r[0-9])?)?$/.test(w)) return " loop: " + w; return /^(new|reload|back)(-update)?-(home|browser)-(phone|computer)$/.test(h) ? " " + h : ""; };

// ---- in the Worker
// what this copy of the Worker saw, for /guard: counts only. It answers even when the store is over its limit.
const TALLY = { since: 0, calls: 0, refused: 0, by: {} };
function tally(p, req, now, refused) {
  TALLY.since ||= now; TALLY.calls++; if (refused) TALLY.refused++;
  const k = p.startsWith("/adb/") ? "/adb" : p.startsWith("/wh/") ? "/wh" : p === "/me" ? "/me" + howOf(req) : p; TALLY.by[k] = (TALLY.by[k] || 0) + 1; TALLY.last = now;
}
// the store did not answer. Over the platform's daily limit it is left alone for a minute, so nothing keeps knocking.
let downUntil = 0, downWhy = "";
const DOWN = () => new Response(JSON.stringify({ error: "down" }), { status: 503, headers: { "content-type": "application/json", "retry-after": "60" } });
export function down(e, now) { const limit = /exceeded|limit/i.test(String(e && e.message)); downWhy = limit ? "daily limit" : "error"; if (limit) downUntil = now + 6e4; return DOWN(); }
export const guardInfo = (now) => ({ store: now < downUntil ? downWhy : "ok",  minutes: TALLY.since ? Math.round((now - TALLY.since) / 6000) / 10 : 0, calls: TALLY.calls, refused: TALLY.refused, lastCallAgeS: TALLY.last ? Math.round((now - TALLY.last) / 1000) : null, by: TALLY.by });
const CALL = new Map(), HELD = new Map(), SEEN = { day: "", n: 0 };
const no = (s, error) => new Response(JSON.stringify({ error, message: "The server is saving its daily limit. Try again later." }), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store", "retry-after": "60" } });
// a Response to send at once, or null = ask the store
export function gate(req, now) {
  const r = gate0(req, now), p = new URL(req.url).pathname; if (p !== "/guard" && PATHS.test(p)) tally(p, req, now, !!r && r.status === 429); return r || (now < downUntil ? DOWN() : null);
}
function gate0(req, now) {
  const p = new URL(req.url).pathname, h = HELD.get(p), H = req.headers;
  if (p === "/guard") return new Response(JSON.stringify(guardInfo(now)), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
  if (!PATHS.test(p)) return new Response("not found", { status: 404 });
  if (h && req.method === "GET" && now - h.at < HOLD[p]) return new Response(h.body, { status: 200, headers: h.headers });
  if (SEEN.day === utc(now) && SEEN.n >= DAY_MAX && !KEEP_ON.test(p) && p !== "/") return no(429, "daylimit");
  // room for 2,000: made-up codes are dropped first, so they can't wipe what is known about an address
  if (CALL.size > 2000) { for (const k of CALL.keys()) if (k[0] === "p") CALL.delete(k); if (CALL.size > 1500) CALL.clear(); }
  // each phone at its own pace, and each address at three times that, so changing the code sent does not get around it
  const ip = H.get("cf-connecting-ip") || "?", id = H.get("x-owner") || H.get("x-user") || H.get("x-follow");
  const B = [["a:" + ip, 3], ...(id ? [["p:" + id, 1]] : [])].map(([k, x]) => {
    const c = CALL.get(k) || { at: now, left: BURST * x };
    c.left = Math.min(BURST * x, c.left + ((now - c.at) / 60000) * PER_MIN * x); c.at = now; CALL.set(k, c); return c;
  });
  if (B.some((c) => c.left < 1)) return no(429, "pace");
  B.forEach((c) => c.left--); return null;
}
// the store tells how many requests it had today; public answers are kept for a moment
export async function passed(req, res, now) {
  const n = +res.headers.get("x-day-n") || 0, p = new URL(req.url).pathname;
  if (n) { SEEN.day = utc(now); SEEN.n = n; }
  const headers = new Headers(res.headers); headers.delete("x-day-n");
  if (HOLD[p] && req.method === "GET" && res.status === 200) { const body = await res.text(); HELD.set(p, { at: now, body, headers }); return new Response(body, { status: 200, headers }); }
  return new Response(res.body, { status: res.status, headers });
}

// ---- in the store: today's count and what asked for it. Kept in memory, written by the timer once a minute and every 20 requests.
let RQ = null, unsaved = 0;
// Early warning to the owner, once a day, long before DAY_MAX: 1,500 requests in an hour in all (one open app makes about 480), or
// one phone with 300 in 10 minutes (an open app makes about 80). Who it was stays in memory only, and the notice does not say.
export const WARN_HOUR = 1500, WARN_PHONE = 300;
const HR = { h: 0, n: 0 }, TEN = { t: 0, by: new Map() }; let warn = "";
function watch(req, p, now) {
  if (p === "/cron") return;
  const h = Math.floor(now / 36e5), t = Math.floor(now / 6e5), id = req.headers.get("x-owner") || req.headers.get("x-user") || req.headers.get("x-follow");
  if (HR.h !== h) { HR.h = h; HR.n = 0; } if (TEN.t !== t) { TEN.t = t; TEN.by.clear(); }
  if (++HR.n === WARN_HOUR) warn ||= "1,500 calls in an hour|One open app makes about 480. Close extra copies of the app.";
  if (id) { const n = (TEN.by.get(id) || 0) + 1; TEN.by.set(id, n); if (n === WARN_PHONE) warn ||= "one phone made 300 calls in 10 min|Normal is about 80. Close the app on every device and open it once."; }
}
// taken by the timer: [title, text], or null
export async function warnTake(st) {
  if (!warn || !RQ) return null; const [a, b] = warn.split("|"); warn = "";
  if (RQ.warned) return null; RQ.warned = true; await st.put("rq", RQ); return ["SERVER - " + a, b];
}
export async function count(st, req, now) {
  const d = utc(now), p = new URL(req.url).pathname, k = p.startsWith("/adb/") ? "/adb" : p.startsWith("/wh/") ? "/wh" : p === "/me" ? "/me" + howOf(req) : p;
  if (!RQ) { const s = await st.get("rq"); RQ ||= s || { day: d, n: 0, by: {} }; }
  if (RQ.day !== d) RQ = { day: d, n: 0, by: {}, last: { day: RQ.day, n: RQ.n } };
  watch(req, p, now); RQ.n++; RQ.by[k] = (RQ.by[k] || 0) + 1;
  if (++unsaved >= 20 || p === "/cron") { unsaved = 0; await st.put("rq", RQ); }
  return RQ.n;
}
export const countInfo = () => RQ && { day: RQ.day, today: RQ.n, stopAt: DAY_MAX, limit: 100000, warned: !!RQ.warned, by: RQ.by, before: RQ.last || null };
