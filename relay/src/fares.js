// Fares (mockup 49B to 52A): what a route costs by day, the flights of one day, and the fares people flagged.
// Source: Google Flights prices read by SerpApi (secret SERP_KEY, free plan, 250 searches a month). Nothing is ever paid: the free plan has no
// paid overflow, and the relay stops by itself before the end of it.
//   LIMIT    searches in any 31 days, everyone and the background checks together (the plan renews on its own date, so no calendar month is assumed)
//   BG_DAY   searches a day the background checks may use. Up to 3 different searches are checked twice a day, 4 to 6 once a day, more are refused.
// The rest is for looking by hand. One answer is shared by everyone who asks the same thing, and two flags on the same route, dates and filters are one search.
export const LIMIT = 240, BG_DAY = 6, HAND_DAY = 25, USER_DAY = 10, MAX_FLAGS = 12, FRESH = 3 * 3600000, AGAIN = 30 * 60000;
const SRC = "https://serpapi.com/search.json", ACC = "https://serpapi.com/account.json", D31 = 31 * 86400000, WAIT = 25000;
const et = (t) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(t));
const hourET = (t) => +new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", hourCycle: "h23" }).format(new Date(t));
export const plus = (d, n) => new Date(Date.parse(d + "T12:00:00Z") + n * 86400000).toISOString().slice(0, 10);
const isD = (d) => /^\d{4}-\d\d-\d\d$/.test(d) && !isNaN(Date.parse(d + "T12:00:00Z")) && plus(d, 0) === d;
const int = (v, a, b, z) => (Number.isInteger(v) && v >= a && v <= b ? v : z);
// A search as the relay keeps it: only known fields, in a fixed order, so the same wish is always the same key. null = not a search.
export function clean(q) {
  if (!q || typeof q !== "object") return null;
  const ap = (x) => (/^[A-Z]{3}$/.test(x) ? x : ""), list = (x, re) => [...new Set((Array.isArray(x) ? x : []).map(String).filter((v) => re.test(v)))].sort().slice(0, 8);
  const o = ap(q.o), d = ap(q.d); if (!o || !d || o === d) return null;
  const hrs = (x) => (Array.isArray(x) && x.length === 2 && int(x[0], 0, 23, -1) >= 0 && int(x[1], 0, 23, -1) >= x[0] && !(x[0] === 0 && x[1] === 23) ? [x[0], x[1]] : null);
  const r = { o, d, nt: int(q.nt, 0, 60, 7), cn: ["0", "1", "e"].includes(q.cn) ? q.cn : "e", cab: int(q.cab, 1, 4, 1), air: list(q.air, /^[A-Z0-9]{2}$/), lt: hrs(q.lt), rt: hrs(q.rt) };
  if (!r.nt) r.rt = null;   // one way
  r.lay = r.cn !== "0" && Array.isArray(q.lay) && int(q.lay[0], 0, 1440, -1) >= 0 && int(q.lay[1], 30, 1440, -1) > q.lay[0] ? [q.lay[0], q.lay[1]] : null;
  r.av = r.cn === "0" ? [] : list(q.av, /^[A-Z]{3}$/); r.dur = int(q.dur, 60, 3000, 0); r.bag = int(q.bag, 0, 1, 0); r.nb = !!q.nb && r.cab === 1; r.max = int(q.max, 20, 20000, 0);
  return r;
}
// The prices by day can't follow every filter, so those are left out of its key. Five weeks are asked at once (one search, whatever its length), starting on a Sunday.
const dayQ = (q) => ({ o: q.o, d: q.d, nt: q.nt, cn: q.cn === "0" ? "0" : "e", cab: q.cab, air: q.air, lt: q.lt, rt: q.rt });
export const blockOf = (d) => { const n = Math.floor((Date.parse(d + "T12:00:00Z") / 86400000 - 3) / 7); return plus("1970-01-04", (n - (((n % 5) + 5) % 5)) * 7); };
export const daysKey = (q, d) => "fc:D" + JSON.stringify([...Object.values(dayQ(q)), blockOf(d)]);
export const listKey = (q, d) => "fc:L" + JSON.stringify([...Object.values(q), d]);
function params(q, day, daily, now) {
  const p = new URLSearchParams({ departure_id: q.o, arrival_id: q.d, type: q.nt ? "1" : "2", currency: "USD", gl: "us", hl: "en", adults: "1", travel_class: String(q.cab), stops: q.cn === "0" ? "1" : "2" });
  if (q.air.length) p.set("include_airlines", q.air.join(",")); if (q.lt) p.set("outbound_times", q.lt.join(",")); if (q.rt) p.set("return_times", q.rt.join(","));
  if (daily) {
    const a = blockOf(day), lo = plus(et(now), 1), hi = plus(et(now), 330), e = plus(a, 34);
    p.set("engine", "google_flights_calendar"); p.set("date_range_start", a < lo ? lo : a); p.set("date_range_end", e > hi ? hi : e); if (q.nt) p.set("round_trip_days", String(q.nt));
  } else {
    p.set("engine", "google_flights"); p.set("outbound_date", day); if (q.nt) p.set("return_date", plus(day, q.nt));
    if (q.lay) p.set("layover_duration", q.lay.join(",")); if (q.av.length) p.set("exclude_conns", q.av.join(",")); if (q.dur) p.set("max_duration", String(q.dur));
    if (q.bag) p.set("bags", String(q.bag)); if (q.nb) p.set("exclude_basic", "true"); if (q.max) p.set("max_price", String(q.max));
  }
  return p;
}
const money = (v) => (typeof v === "number" && isFinite(v) && v > 0 ? Math.round(v) : null);
export function parseDays(j) {
  const o = {}; for (const x of Array.isArray(j.prices) ? j.prices : []) { const p = money(x && x.price); if (p && isD(String(x.outbound_date))) { const d = x.outbound_date; if (!o[d] || p < o[d]) o[d] = p; } }
  return o;
}
export function parseList(j, q) {
  const out = [], seen = new Set(), s = (v, n) => String(v || "").replace(/[<>&"]/g, "").slice(0, n), hm = (t) => (/^\d{4}-\d\d-\d\d \d\d?:\d\d$/.test(t || "") ? t.slice(0, 11) + t.slice(11).padStart(5, "0") : "");
  for (const x of [...(Array.isArray(j.best_flights) ? j.best_flights : []), ...(Array.isArray(j.other_flights) ? j.other_flights : [])]) {
    const S = Array.isArray(x && x.flights) ? x.flights : [], p = money(x && x.price); if (!S.length || !p) continue;
    const fl = S.map((g) => s(g.flight_number, 9).toUpperCase().replace(/\s+/g, "")), A = S[0].departure_airport || {}, B = S[S.length - 1].arrival_airport || {}, dep = hm(A.time), arr = hm(B.time);
    if (!dep || !arr || fl.some((n) => !/^[A-Z0-9]{2}\d{1,4}$/.test(n))) continue;
    const con = S.length - 1; if (con > 1 || (q.cn === "0" && con) || (q.cn === "1" && !con)) continue;   // never more than one connection; "1 connection" means exactly one
    const k = fl.join("+"); if (seen.has(k)) continue; seen.add(k);
    const L = (Array.isArray(x.layovers) ? x.layovers : [])[0];
    out.push({ fl, al: s([...new Set(S.map((g) => g.airline))].join(" and "), 40), dep, arr, o: s(A.id, 3), d: s(B.id, 3), min: int(x.total_duration, 1, 6000, 0), via: con ? s((L && L.id) || (S[0].arrival_airport || {}).id, 3) : "", lay: con && L ? int(L.duration, 1, 3000, 0) : 0, p });
  }
  return out.slice(0, 40);
}
// ---- the count. Written before asking, taken back only when the source says it did not count the search (an error).
let chain = Promise.resolve();
const turn = (fn) => { const g = chain.then(fn, fn); chain = g.catch(() => {}); return g; };
const load = async (st, now) => { const c = (await st.get("fare")) || {}; return { ...c, L: (c.L || []).filter((x) => now - x[0] < D31) }; };
const count = (c, now) => { const t = et(now), h = c.L.filter((x) => x[1]); return { all: c.L.length, hand: h.length, bg: c.L.length - h.length, handToday: h.filter((x) => et(x[0]) === t).length }; };
// what is left: the smaller of our own count and what SerpApi's own (free) account page said last
const left = (c, now) => Math.max(0, Math.min(LIMIT - c.L.length, c.acc && now - c.acc.at < 2 * 86400000 ? c.acc.left - 5 - c.L.filter((x) => x[0] >= c.acc.at).length : 1e9));
async function account(st, env, now, get) {
  const c = await load(st, now); if (c.accTry && now - c.accTry < 6 * 3600000) return;
  c.accTry = now; await st.put("fare", c);
  try { const r = await get(ACC + "?api_key=" + encodeURIComponent(env.SERP_KEY), {}), j = r.ok ? await r.json() : null, n = j && j.total_searches_left;
    if (Number.isInteger(n)) { const c2 = await load(st, now); c2.acc = { at: now, left: n, per: int(j.searches_per_month, 1, 1e6, 0), day: isD(String(j.plan_renewal_date)) ? j.plan_renewal_date : "" }; await st.put("fare", c2); } } catch (e) {}
}
const BUSY = {};
// who: a person's id when somebody asked, "" for the background. Gives { v, at } or { err }.
async function ask(st, env, now, q, day, daily, who, get, perDay, force) {
  const k = daily ? daysKey(q, day) : listKey(q, day), c0 = await st.get(k);
  if (c0 && now - c0.at < (force ? AGAIN : FRESH)) return c0;
  if (!env.SERP_KEY) return { err: "off" };
  return BUSY[k] ||= (async () => { try { return await turn(async () => {
    await account(st, env, now, get);
    const c = await load(st, now), n = count(c, now);
    if (c.rest && now < c.rest) return { err: "feed" };
    if (left(c, now) < 1) return { err: "month" };
    if (who) {
      if (n.hand >= LIMIT - perDay * 31) return { err: "kept" };
      if (n.handToday >= HAND_DAY || (who !== "owner" && c.L.filter((x) => x[1] === who && et(x[0]) === et(now)).length >= USER_DAY)) return { err: "day" };
    }
    const mark = [now, who || 0]; c.L.push(mark); await st.put("fare", c);
    let j = null, code = 0;
    try { const r = await get(SRC + "?" + params(q, day, daily, now) + "&api_key=" + encodeURIComponent(env.SERP_KEY), {}); code = r.status; j = JSON.parse(await r.text()); } catch (e) { if (e && e.name !== "TimeoutError" && !code) code = -1; }
    const none = j && /hasn't returned any results|no results/i.test(String(j.error || "")), ok = code === 200 && j && (!j.error || none), d = await load(st, now);
    if (!ok && code && code !== 200) { const i = d.L.findIndex((x) => x[0] === mark[0] && x[1] === mark[1]); if (i >= 0) d.L.splice(i, 1); }
    d.last = { at: now, ok: !!ok, status: code, days: !!daily };
    if (!ok) { if (code !== 400) d.rest = now + (code === 429 || code === 401 || code === 403 ? 3600000 : 5 * 60000);   // a refused wish stops only itself, anything else gives the source a rest
      await st.put("fare", d); return { err: "feed" }; }
    delete d.rest; await st.put("fare", d);
    const v = { at: now, v: daily ? parseDays(j) : parseList(j, q) }; await st.put(k, v); return { ...v, fresh: 1 };
  }); } finally { delete BUSY[k]; } })();
}
// ---- flags. fq:<person> = [{ id, q, day, w: 1 for "cheapest of the week", fl: flight numbers, t, h: [[time, price]], tell: any | drop | no, miss }]
const all = async (st) => [...(await st.list({ prefix: "fq:" }))];
const gk = (f) => (f.w ? daysKey(f.q, f.day) : listKey(f.q, f.day));
const lastDay = (f) => (f.w ? plus(f.day, 6) : f.day);
const groups = (A) => { const G = new Map(); for (const [k, L] of A) for (const f of L) { const g = gk(f); if (!G.has(g)) G.set(g, { k: g, q: f.q, day: f.day, w: f.w, on: [] }); G.get(g).on.push([k.slice(3), f.id]); } return G; };
const paceOf = (n) => (n * 2 <= BG_DAY ? 2 : 1), perDayOf = (n) => n * paceOf(n);
export const priceOf = (f, v) => { if (f.w) { const P = Array.from({ length: 7 }, (_, i) => v[plus(f.day, i)]).filter(Boolean); return P.length ? Math.min(...P) : null; } const x = v.find((y) => y.fl.join("+") === f.fl.join("+")); return x ? x.p : null; };
// a new answer, wherever it came from, reaches every flag it answers. seen = the person looking at it now: no notification for that one.
async function spread(st, now, key, r, seen, tell) {
  for (const [k] of await all(st)) {
    const uid = k.slice(3), say = [];
    await turnF(async () => { const L = (await st.get(k)) || []; let ch = false;
      for (const f of L) { if (gk(f) !== key || (f.at || 0) >= r.at) continue; f.at = r.at; ch = true; const p = priceOf(f, r.v), was = f.h.length ? f.h[f.h.length - 1][1] : null;
        if (p == null) { f.miss = (f.miss || 0) + 1; continue; }
        f.miss = 0; f.h = [...f.h, [r.at, p]].slice(-400);
        if (was != null && p !== was && uid !== seen && (f.tell === "any" || (f.tell === "drop" && p < was))) say.push([f, was, p]); }
      if (ch) await st.put(k, L); });
    for (const [f, was, p] of say) { const t = "FARE " + f.q.o + "-" + f.q.d + " - $" + was + " to $" + p; await tell(uid, t, nameOf(f) + ", " + (p === f.h[0][1] ? "same as" : "$" + Math.abs(p - f.h[0][1]) + (p < f.h[0][1] ? " less than" : " more than")) + " when you flagged it"); }
  }
}
let chainF = Promise.resolve();
const turnF = (fn) => { const g = chainF.then(fn, fn); chainF = g.catch(() => {}); return g; };
const dShort = (d) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" }).format(new Date(d + "T12:00:00Z"));
const nameOf = (f) => (f.w ? "Cheapest leaving " + dShort(f.day) + " to " + dShort(lastDay(f)) : f.fl.map((n) => n.slice(0, 2) + " " + n.slice(2)).join(" and ") + " on " + dShort(f.day));
// Checks: from 7:00 and, with up to 3 different searches, again from 17:00 Eastern. One search a minute at most; a failed one is tried again after 30 minutes, twice a slot.
export async function runFares(env, st, now, tell, get0) {
  const get = get0 || ((u, o) => fetch(u, { ...o, signal: AbortSignal.timeout(WAIT) })), today = et(now);
  let A = await all(st); if (!A.length) return "none";
  for (const [k, L] of A) { const u = await st.get("u:" + k.slice(3)); if (!u || u.blocked) { if (!u) await st.delete(k); continue; } if (L.some((f) => lastDay(f) < today)) await turnF(async () => { const M = ((await st.get(k)) || []).filter((f) => lastDay(f) >= today); if (M.length) await st.put(k, M); else await st.delete(k); }); }
  A = []; for (const [k, L] of await all(st)) { const u = await st.get("u:" + k.slice(3)); if (u && !u.blocked) A.push([k, L]); }
  const G = groups(A), h = hourET(now), pace = paceOf(G.size); if (h < 7) return "night";
  if (!env.SERP_KEY) return "off";
  { const c = await load(st, now); if (c.rest && now < c.rest) return "resting"; }
  const from = pace === 2 && h >= 17 ? 17 : 7, slot = today + "/" + from, S = (await st.get("fslot")) || {}, T = S.slot === slot ? S.t : {};
  for (const g of G.values()) {
    const t = T[g.k] || { n: 0, at: 0 }; if (t.done || t.n >= 2 || now - t.at < 30 * 60000) continue;
    T[g.k] = { n: t.n + 1, at: now }; await st.put("fslot", { slot, t: T });
    const r = await ask(st, env, now, g.q, g.day, g.w, "", get, perDayOf(G.size));
    if (r.err) { if (r.err === "month") { T[g.k].n = 2; await st.put("fslot", { slot, t: T }); } return r.err; }
    T[g.k].done = 1; await st.put("fslot", { slot, t: T }); await spread(st, now, g.k, r, "", tell);
    return "checked";
  }
  return "ok";
}
export async function tidy(st, now) { for (const [k, v] of await st.list({ prefix: "fc:" })) if (now - v.at > 36 * 3600000) await st.delete(k); }
const SAY = { off: "Fares are not connected yet.", month: "The free searches for this month are used up. The last prices stay.", kept: "The free searches that are left are kept for the fares you track.", day: "Enough fare searches for today. Flagged fares are still checked.", feed: "The fare source did not answer. Try again in a few minutes." };
// the screens. u = the person's id. Gives [answer, status].
export async function fares(p, body, id, env, st, now, tell, get0) {
  const get = get0 || ((u, o) => fetch(u, { ...o, signal: AbortSignal.timeout(WAIT) })), A = await all(st), G = groups(A), k = "fq:" + id, mine = ((await st.get(k)) || []).filter((f) => lastDay(f) >= et(now));
  const info = async (M) => { const c = await load(st, now), n = groups(await all(st)).size; return { on: !!env.SERP_KEY, left: left(c, now), of: LIMIT, pace: paceOf(n), flags: (M || mine).map((f) => ({ ...f, g: gk(f) })) }; };
  if (p === "/fares") return [{ ok: true, ...(await info()) }, 200];
  if (p === "/fares/tell") { let M = mine; if (!["any", "drop", "no"].includes(body.tell)) return [{ error: "tell", message: "Unknown choice" }, 400]; await turnF(async () => { M = (await st.get(k)) || []; for (const f of M) if (f.id === body.id) f.tell = body.tell; await st.put(k, M); }); return [{ ok: true, ...(await info(M)) }, 200]; }
  if (p === "/fares/unflag") { let M = []; await turnF(async () => { M = ((await st.get(k)) || []).filter((f) => f.id !== body.id); if (M.length) await st.put(k, M); else await st.delete(k); }); return [{ ok: true, ...(await info(M)) }, 200]; }
  const q = clean(body.q), day = String(body.day || ""), today = et(now);
  if (!q) return [{ error: "route", message: "Type two different airports, 3 letters each." }, 400];
  if (!isD(day) || day > plus(today, 330)) return [{ error: "day", message: "Pick a day in the next 11 months." }, 400];
  if (p === "/fares/days" || p === "/fares/list") {
    const daily = p === "/fares/days"; if (!daily && day < today) return [{ error: "day", message: "That day has passed." }, 400];
    if (daily && plus(blockOf(day), 34) <= today) return [{ error: "day", message: "Those days have passed." }, 400];
    const key = daily ? daysKey(q, day) : listKey(q, day);
    const keys = daily ? { dk: key } : { lk: listKey({ ...q, max: 0 }, day) };   // how the app knows which of these are flagged
    if (body.peek) { const c = await st.get(key); return [{ ok: true, ...keys, ...(c ? { at: c.at, v: c.v } : { v: null }), ...(await info()) }, 200]; }
    const r = await ask(st, env, now, q, day, daily, id, get, perDayOf(G.size), !!body.force);
    if (r.err) { const c = await st.get(key); return [{ error: r.err, message: SAY[r.err], ...(c ? { at: c.at, v: c.v } : {}) }, r.err === "off" ? 503 : r.err === "feed" ? 502 : 429]; }
    if (r.fresh) await spread(st, now, key, r, id, tell);
    return [{ ok: true, ...keys, at: r.at, v: r.v, ...(await info(((await st.get(k)) || []).filter((f) => lastDay(f) >= today))) }, 200];
  }
  if (p === "/fares/flag") {
    const w = body.w ? 1 : 0, Q = { ...q, max: 0 }, D = w ? plus(blockOf(day), Math.floor((Date.parse(day) - Date.parse(blockOf(day))) / 6048e5) * 7) : day;
    const fl = w ? [] : (Array.isArray(body.fl) ? body.fl : []).map(String).filter((x) => /^[A-Z0-9]{2}\d{1,4}$/.test(x)).slice(0, 2);
    if ((!w && !fl.length) || (w ? plus(D, 6) : D) < today) return [{ error: "flag", message: "That fare can't be tracked." }, 400];
    const f = { id: crypto.randomUUID().slice(0, 8), q: w ? { ...Q, ...clean(dayQ(q)) } : Q, day: D, w, fl, t: now, h: [], tell: "any" };
    // the first price is taken from the relay's own saved answer, never from the phone
    const c = (await st.get(w ? daysKey(q, D) : listKey(Q, D))) || (!w && (await st.get(listKey(q, D)))) || null, pr = c ? priceOf(f, c.v) : null; if (pr == null) return [{ error: "flag", message: "Show the fares again first, then flag it." }, 400];
    f.h = [[c.at, pr]]; f.at = c.at; if (!w) { const x = c.v.find((y) => y.fl.join("+") === fl.join("+")); f.x = { al: x.al, dep: x.dep, arr: x.arr, via: x.via, lay: x.lay, min: x.min }; }
    let out = null, M = mine;
    await turnF(async () => {
      const B = await all(st), GG = groups(B); M = ((await st.get(k)) || []).filter((g) => lastDay(g) >= today);
      if (M.some((g) => gk(g) === gk(f) && !!g.w === !!w && g.fl.join() === fl.join() && g.day === D)) return;
      if (M.length >= MAX_FLAGS) { out = [{ error: "many", message: "You can flag up to " + MAX_FLAGS + " fares. Remove one first." }, 400]; return; }
      if (!GG.has(gk(f)) && GG.size >= BG_DAY) { out = [{ error: "many", message: "The free searches cover " + BG_DAY + " different routes or dates, and all are in use. Remove a flag first." }, 400]; return; }
      M.push(f); await st.put(k, M);
    });
    return out || [{ ok: true, ...(await info(M)) }, 200];
  }
  return [{ error: "notfound", message: "Unknown request" }, 404];
}
// for the public status page: counts only, never a route or a person
export async function fareInfo(env, st, now) { const c = await load(st, now), n = count(c, now), g = groups(await all(st)).size; return { keySet: !!env.SERP_KEY, used31d: n.all, byHand: n.hand, checks: n.bg, limit: LIMIT, left: left(c, now), tracked: g, perDay: perDayOf(g), account: c.acc ? { left: c.acc.left, ageH: Math.round((now - c.acc.at) / 3600000) } : null, last: c.last || null }; }
