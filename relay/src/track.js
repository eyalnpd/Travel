// What was tracked, and which source knew each change first. Built for the Trip report and the owner's list "Flights and trips tracked".
// It never asks any feed for anything: it only writes down answers the relay already has. Names are kept in "hy:" records only,
// which are answered to the owner alone and never appear on the public status page.
//   hy:<time>:<id>   one tracked trip, watched flight or watched plane of one person     hyo:<person>  that person's open ones
//   rp:<flight>      one flight: every change with the time each source reported it      hy0           when keeping started
const LK = new Map();
function lock(k, fn) { const p = (LK.get(k) || Promise.resolve()).catch(() => {}).then(fn); LK.set(k, p); p.catch(() => {}).then(() => { if (LK.get(k) === p) LK.delete(k); }); return p; }
const M = 60000, H = 60 * M, DAY = 24 * H, SLIP = 10 * M, LATE = 10 * M, TOL = 3 * M;
const ms = (s) => (s ? Date.parse(String(s).replace(" ", "T")) || 0 : 0), utc = (o) => ms(o && o.utc);
const off = (o) => { const m = /([+-])(\d\d):(\d\d)$/.exec((o && o.local) || ""); return m ? (m[1] === "-" ? -1 : 1) * (+m[2] * 60 + +m[3]) : null; };
const clean = (v) => String(v || "").replace(/[^A-Za-z0-9 -]/g, "").slice(0, 8);
const fk = (f) => f.c + f.n + "_" + f.date, rk = (f) => "rp:" + fk(f) + ":" + (f.o || "") + (f.d || "");
const dep0 = (f) => ms(f.dep) || ms(f.date + "T12:00:00Z"), arr0 = (f) => ms(f.arr) || dep0(f) + 6 * H;
const pick = (f) => ({ c: f.c, n: f.n, o: f.o, d: f.d, date: f.date, dep: f.dep, arr: f.arr });
const nmOf = (f) => f.c + " " + f.n;

// ---- the flight's own record. It exists only for flights somebody tracks, so a plain search leaves nothing behind.
async function openRec(st, f, now) {
  const k = rk(f);
  await lock(k, async () => { if (!(await st.get(k))) await st.put(k, { f: pick(f), at: now, sr: {}, V: {}, R: [], E: {}, N: [], un: 0, fa: 0 }); });
}
const recsOf = async (st, num, date) => [...(await st.list({ prefix: "rp:" + num + "_" + date + ":" }))].map(([k]) => k);
async function edit(st, k, fn) { return lock(k, async () => { const r = await st.get(k); if (!r) return; const was = JSON.stringify(r); fn(r); if (JSON.stringify(r) !== was) await st.put(k, r); }); }
// One answer of one source. x: dep, gate, gateD, belt = what it says now; out, off, on, in = { h: when it happened, 0 if not told }; cx, dv
export function take(r, src, now, x) {
  if (now > arr0(r.f) + 18 * H) return;
  const none = !Object.keys(r.sr).length, first = !r.sr[src];
  const same = (w, a, b, tol) => a === b || (w === "dep" && tol && Math.abs(a - b) < TOL);
  for (const w of ["dep", "gate", "gateD", "belt"]) {
    const v = x[w]; if (!v || (w === "dep" && (r.E.out || r.E.off || x.out || x.off))) continue;
    const c = r.V[w] || (r.V[w] = { s: {} }), had = c.s[src];
    if (had !== undefined && same(w, had, v)) continue;
    c.s[src] = v;
    if (c.v === undefined && none) { c.v = c.b = v; c.by = src; continue; }                   // what was known when tracking started is not a change
    const L = r.R.filter((q) => q.w === w), hit = L.filter((q) => same(w, q.b, v, !q.s[src]) && !q.s[src]).pop();
    if (hit) { hit.s[src] = now; continue; }                                                 // another source already said this
    if (c.v !== undefined && same(w, c.v, v, c.by !== src)) continue;
    if (had === undefined && (v === c.b || L.some((q) => q.a === v || q.b === v))) continue;    // its first answer is simply an old one
    if (w === "dep" && c.v === undefined) { c.v = c.b = v; c.by = src; continue; }
    if (r.R.length < 60) r.R.push({ w, a: c.v || "", b: v, t: now, s: { [src]: now } });
    c.v = v; c.by = src;
  }
  for (const w of ["out", "off", "on", "in", "cx", "dv"]) {
    const v = x[w]; if (!v) continue;
    const e = r.E[w] || (r.E[w] = { t: now, s: {}, h: {}, ...(none ? { b: 1 } : {}) });
    if (!e.s[src]) e.s[src] = now;
    if (v.h) e.h[src] = v.h;
  }
  if (x.sD) r.sD = x.sD; if (x.sA) r.sA = x.sA; if (x.eA) r.eA = x.eA;
  if (x.oO != null) r.oO = x.oO; if (x.oD != null) r.oD = x.oD;
  if (first) r.sr[src] = now;
}
// the airline feed. It does not tell reaching the gate apart from landing, so "Arrived" counts as landed only.
export function fromMain(y) {
  const D = y.departure || {}, R = y.arrival || {}, S = String(y.status || "").replace(/ /g, ""), tk = utc(D.runwayTime) && utc(D.runwayTime) <= Date.now() && Math.abs(utc(D.runwayTime) - utc(D.revisedTime)) <= 2 * M, up = tk || ["EnRoute", "Approaching", "Arrived"].includes(S), gone = up || S === "Departed" || S === "Diverted";
  return { ...(gone || /^Cancel/.test(S) ? {} : { dep: utc(D.revisedTime) || utc(D.scheduledTime) }), gate: clean(D.gate), gateD: clean(R.gate), belt: clean(R.baggageBelt), sD: utc(D.scheduledTime), sA: utc(R.scheduledTime), eA: utc(R.revisedTime) || utc(R.scheduledTime), oO: off(D.scheduledTime), oD: off(R.scheduledTime),
    ...(gone ? { out: { h: 0 } } : {}), ...(up ? { off: { h: utc(D.runwayTime) } } : {}), ...(S === "Arrived" ? { on: { h: utc(R.runwayTime) } } : {}), ...(/^Cancel/.test(S) ? { cx: {} } : {}), ...(S === "Diverted" ? { dv: {} } : {}) };
}
// the second source
export function fromSecond(g, tz) {
  const gone = g.out_a || g.off_a, o = tz(g.out_s || g.out_a, g.otz), d = tz(g.in_s || g.in_a, g.dtz);
  return { ...(gone || g.cancelled ? {} : { dep: ms(g.out_e || g.out_s) }), gate: clean(g.gate_o), gateD: clean(g.gate_d), belt: clean(g.bag), sD: ms(g.out_s), sA: ms(g.in_s), eA: ms(g.in_a || g.in_e || g.in_s), ...(g.otz && o != null ? { oO: o } : {}), ...(g.dtz && d != null ? { oD: d } : {}),
    ...(gone ? { out: { h: ms(g.out_a) } } : {}), ...(g.off_a ? { off: { h: ms(g.off_a) } } : {}), ...(g.on_a && !g.diverted ? { on: { h: ms(g.on_a) } } : {}), ...(g.in_a && !g.diverted ? { in: { h: ms(g.in_a) } } : {}), ...(g.cancelled ? { cx: {} } : {}), ...(g.diverted ? { dv: {} } : {}) };
}
export const track = {
  // an answer of the airline feed for a flight number and day
  async main(st, num, date, list, now, units) {
    for (const k of await recsOf(st, num, date)) await edit(st, k, (r) => {
      const f = r.f, y = (Array.isArray(list) ? list : []).filter((y) => y && !y.isCargo && y.departure && y.arrival && (!f.o || (y.departure.airport || {}).iata === f.o) && (!f.d || (y.arrival.airport || {}).iata === f.d) && Math.abs(utc(y.departure.scheduledTime) - dep0(f)) < 12 * H).sort((a, b) => Math.abs(utc(a.departure.scheduledTime) - dep0(f)) - Math.abs(utc(b.departure.scheduledTime) - dep0(f)))[0];
      if (y) take(r, "af", now, fromMain(y));
      if (units) r.un += units;
    });
  },
  async second(st, num, date, g, now, tz) { for (const k of await recsOf(st, num, date)) await edit(st, k, (r) => { if ((!r.f.o || !g.o || g.o === r.f.o) && (!r.f.d || !g.d || g.diverted || g.d === r.f.d)) take(r, "fa", now, fromSecond(g, tz)); }); },
  // what the plane itself was seen doing. rec = the plane's record, names = the new events
  async plane(st, rec, names, now) {
    const num = String(rec.nm || "").replace(/[^A-Za-z0-9]/g, ""), W = { push: "out", off: "off", land: "on", gate: "in", div: "dv" };
    if (!num || !names.some((n) => W[n])) return;
    for (const [k, q] of await st.list({ prefix: "rp:" + num + "_" })) {
      if (Math.abs(dep0(q.f) - rec.dep) > 6 * H || (q.f.o && q.f.o !== rec.O.c) || (q.f.d && q.f.d !== rec.D.c)) continue;
      await edit(st, k, (r) => { for (const n of names) if (W[n]) take(r, "ps", now, { [W[n]]: n === "div" ? {} : { h: n === "off" && rec.ev.offEst ? 0 : rec.ev[n] } }); });
    }
  },
  // a notification that the phone's service accepted
  async told(st, uid, title, body, now) {
    const m = /^([A-Z0-9]{2}) (\d{1,4}) (.+)$/.exec(title), t = m && m[3];
    const w = !t ? "" : t === "pushed back" ? "out" : t === "took off" ? "off" : t === "landed" ? "on" : t === "cancelled" ? "cx" : t === "diverted" ? "dv" : t === "baggage" ? "belt" : /^gate (changed|assigned)$/.test(t) ? "gate" : /^arrival gate/.test(t) ? "gateD" : /^(delayed|time changed)$/.test(t) && /Departs /.test(body) ? "dep" : t === "may leave late" ? "early" : "";
    if (!w) return;
    const k = [...(await st.list({ prefix: "rp:" + m[1] + m[2] + "_" }))].filter(([, q]) => now > dep0(q.f) - 3 * DAY && now < arr0(q.f) + 18 * H).sort((a, b) => Math.abs(dep0(a[1].f) - now) - Math.abs(dep0(b[1].f) - now)).map(([k]) => k)[0];
    if (k) await edit(st, k, (r) => { if (w === "early") { if (!r.early) r.early = now; } else r.N = [...r.N, { u: uid, w, t: now }].slice(-80); });
  },
  async early(st, num, date, now) { for (const k of await recsOf(st, num, date)) await edit(st, k, (r) => { if (!r.early) r.early = now; }); },
  async cost(st, num, date, units, calls) { for (const k of await recsOf(st, num, date)) await edit(st, k, (r) => { r.un += units || 0; r.fa += calls || 0; }); },

  // ---- who tracks what. Called every time an app saves its trip.
  async trip(st, uid, name, flights, watch, now, fols) {
    const soon = (f) => /^[A-Z0-9]{2,3}$/.test(f.c || "") && /^\d{1,4}$/.test(f.n || "") && arr0(f) > now - 6 * H;
    await lock("hyo:" + uid, async () => {
      const P = (await st.get("hyo:" + uid)) || { t: "", w: {}, p: {} }, was = JSON.stringify(P);
      let cur = P.t ? await st.get(P.t) : null; const cw = JSON.stringify(cur);
      const gone = (g) => now > dep0(g);
      const hit = cur && flights.some((f) => cur.fl.some((g) => fk(g) === fk(f)));
      const next = cur && !hit && flights.some((f) => cur.fl.some((g) => !g.rm && Math.abs(dep0(f) - arr0(g)) < DAY));    // a flight added right after the old ones were taken off
      if (cur) {
        // a flight taken off: a slip of under 10 minutes leaves no trace, one that had not left yet is kept as removed
        cur.fl = cur.fl.filter((g) => { if (flights.some((f) => fk(f) === fk(g))) { delete g.rm; return true; } if (gone(g) || g.rm) return true; if (now - g.at < SLIP) return false; g.rm = now; return true; });
        if (!cur.fl.length && !flights.some(soon)) { await st.delete(P.t); await bump(st, -1); cur = null; P.t = ""; }
        else if (!flights.length || !(hit || next)) { if (JSON.stringify(cur) !== cw) await st.put(P.t, cur); if (!cur.fl.length) { await st.delete(P.t); await bump(st, -1); } cur = null; P.t = ""; }
      }
      const add = flights.filter((f) => soon(f) && !(cur && cur.fl.some((g) => fk(g) === fk(f))));
      if (add.length) {
        if (!cur) { P.t = newKey(now); cur = { k: "t", uid, at: now, fl: [], fol: [] }; await bump(st, 1); }
        for (const f of add) { cur.fl.push({ ...pick(f), at: now }); await openRec(st, f, now); }
      }
      if (cur) {
        for (const f of flights) { const g = cur.fl.find((g) => fk(g) === fk(f)); if (g && f.dep && (g.dep !== f.dep || g.arr !== f.arr)) { g.dep = f.dep; g.arr = f.arr; } }
        cur.name = name || cur.name || ""; cur.fol = [...new Set([...(cur.fol || []), ...(fols || [])])];
        if (JSON.stringify(cur) !== cw) await st.put(P.t, cur);
      }
      for (const f of watch.filter(soon)) if (!P.w[fk(f)]) { const k = newKey(now); P.w[fk(f)] = k; await st.put(k, { k: "w", uid, name, at: now, fl: [{ ...pick(f), at: now }] }); await bump(st, 1); await openRec(st, f, now); }
      for (const q of Object.keys(P.w)) if (!watch.some((f) => fk(f) === q)) {
        const e = await st.get(P.w[q]);
        if (e) { if (now - e.at < SLIP && !gone(e.fl[0])) { await st.delete(P.w[q]); await bump(st, -1); } else await st.put(P.w[q], { ...e, end: now }); }
        delete P.w[q];
      }
      if (JSON.stringify(P) !== was) await st.put("hyo:" + uid, P);
    });
  },
  async planes(st, uid, name, regs, now) {
    await lock("hyo:" + uid, async () => {
      const P = (await st.get("hyo:" + uid)) || { t: "", w: {}, p: {} }, was = JSON.stringify(P);
      for (const reg of regs) if (!P.p[reg]) { const k = newKey(now); P.p[reg] = k; await st.put(k, { k: "p", uid, name, at: now, reg }); await bump(st, 1); }
      for (const reg of Object.keys(P.p)) if (!regs.includes(reg)) {
        const e = await st.get(P.p[reg]);
        if (e && !e.end) { if (now - e.at < SLIP) { await st.delete(P.p[reg]); await bump(st, -1); } else await st.put(P.p[reg], { ...e, end: now }); }
        delete P.p[reg];
      }
      if (JSON.stringify(P) !== was) await st.put("hyo:" + uid, P);
    });
  },
  // the relay itself ended a watched plane: it landed, went silent, or the trip was over
  async planeEnd(st, r) {
    for (const uid of Object.keys(r.subs || {})) await lock("hyo:" + uid, async () => { const k = (((await st.get("hyo:" + uid)) || {}).p || {})[r.reg], e = k && (await st.get(k)); if (e && !e.end) await st.put(k, { ...e, end: r.done, why: r.why || "" }); });
  },
  async follower(st, uid, name) {
    if (!name) return;
    await lock("hyo:" + uid, async () => { const k = ((await st.get("hyo:" + uid)) || {}).t, e = k && (await st.get(k)); if (e && !(e.fol || []).includes(name)) await st.put(k, { ...e, fol: [...(e.fol || []), name] }); });
  },
  // once, when this is switched on: what people are tracking at that moment
  async start(st, now) {
    if (await st.get("hy0")) return;
    await st.put("hy0", now);
    const tl = [...(await st.list({ prefix: "tl:" }))].map(([, r]) => r);
    for (const [k, u] of await st.list({ prefix: "u:" })) {
      if (u.blocked || u.role === "f") continue;
      const id = k.slice(2), t = (await st.get("t:" + id)) || {};
      await track.trip(st, id, u.name || "", t.flights || [], t.watch || [], now, []);
      await track.planes(st, id, u.name || "", tl.filter((r) => (r.subs || {})[id] && !r.done).map((r) => r.reg), now);
    }
  },
};
let SEQ = 0;
const newKey = (now) => "hy:" + String(now).padStart(14, "0") + ":" + String(SEQ++ % 1000).padStart(3, "0") + Math.random().toString(36).slice(2, 6);
const bump = (st, n) => lock("hyn", async () => st.put("hyn", Math.max(0, ((await st.get("hyn")) || 0) + n)));

// ---- reading it back
const SN = { af: "Airline feed", fa: "2nd source", ps: "Plane signal" };
const hm = (t, o) => { const d = new Date(t + (o || 0) * M); return String(d.getUTCHours()).padStart(2, "0") + ":" + String(d.getUTCMinutes()).padStart(2, "0"); };
const dayT = (s) => { const d = new Date(s + "T12:00:00Z"); return isNaN(d) ? "" : ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getUTCDay()] + " " + ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()] + " " + d.getUTCDate(); };
const dayE = (t) => dayT(new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(t))), hmE = (t) => new Date(t).toLocaleTimeString("en-GB", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit" });
// when it happened: the second source has the airline's own times, then the feed's runway times, then what the plane showed
const when = (e) => (e ? e.h.fa || e.h.af || e.h.ps || 0 : 0);
const long = (n) => (n < 60 ? n + " min" : Math.floor(n / 60) + " h" + (n % 60 ? " " + (n % 60) + " min" : ""));
const isOver = (r, f, now) => !!(r && (r.E.in || r.E.cx || r.E.dv || (r.E.on && now > (when(r.E.on) || r.E.on.t) + 45 * M))) || now > Math.max(arr0(f), (r && r.eA) || 0) + 3 * H;
// The changes of one flight, each with who knew it first. "ok", "late" (known more than 10 min after it happened) or "miss" (too late to use, or never).
export function rowsOf(r, uid, now) {
  const f = r.f, oO = r.oO || 0, oD = r.oD == null ? oO : r.oD, E = r.E, out = [], parked = when(E.in) || (E.in && E.in.t) || 0, left = when(E.out) || when(E.off) || 0, over = isOver(r, f, now);
  const list = (s, o, want) => want.filter((q) => s[q] || r.sr[q]).sort((a, b) => (s[a] || 9e15) - (s[b] || 9e15)).map((q, i) => [SN[q], s[q] ? hm(s[q], o) : "not reported", s[q] && !i ? "G" : s[q] ? "" : "M"]);
  const who = (s) => Object.keys(s).sort((a, b) => s[a] - s[b])[0], note = (w, a, b, o) => { const n = r.N.find((n) => n.u === uid && n.w === w && n.t >= a - 2 * M && n.t < b); return [["Notice sent", n ? hm(n.t, o) : "none", n ? "" : "M"]]; };
  for (const c of r.R) {
    if (c.w === "dep" && left && c.t > left && c.b > left && (E.off || E.out.h.fa || c.b <= c.t + 2 * M)) continue;       // told after it had left the gate: the takeoff, not a delay
    const arrival = c.w === "gateD" || c.w === "belt", o = arrival ? oD : oO, nx = r.R.find((q) => q.w === c.w && q.t > c.t), val = c.w === "dep" ? (v) => hm(v, oO) : (v) => v;
    const t = c.w === "dep" ? "Departure " + val(c.a) + " \u2192 " + val(c.b) : c.w === "belt" ? "Belt " + (c.a ? c.a + " \u2192 " + c.b : c.b + " posted") : (c.w === "gateD" ? "Arrival gate at " + f.d + ", " : "Gate ") + (c.a ? c.a + " \u2192 " + c.b : c.b + (c.w === "gateD" ? "" : " posted"));
    const miss = c.w === "gateD" ? parked && c.t > parked : c.w === "gate" ? left && c.t > left : 0, was = c.w === "gateD" ? parked : left;
    out.push({ w: c.w, at: c.t, st: miss ? "miss" : "ok", who: who(c.s), t, sub: miss ? "App knew " + hm(c.t, o) + ", after you " + (c.w === "gateD" ? "parked" : "left") : "First: " + SN[who(c.s)], val: miss ? "Missed" : "known " + hm(c.t, o),
      src: [...(miss ? [[c.w === "gateD" ? "You parked" : "You left", hm(was, o), ""]] : []), ...list(c.s, o, ["af", "fa"]), ...note(c.w, c.t, nx ? nx.t : 9e15, o)],
      note: c.w === "dep" && c.b > c.a && r.early && r.early < c.t && !r.R.some((q) => q.w === "dep" && q.b > q.a && q.t < c.t) ? "Early sign from the plane at " + hm(r.early, oO) + ", " + long(Math.round((c.t - r.early) / M)) + " sooner." : "" });
  }
  const T = { out: "Pushback", off: "Took off", on: "Landed", in: "At the gate", cx: "Cancelled", dv: "Diverted" }, can = { out: ["af", "fa", "ps"], off: ["af", "fa", "ps"], on: ["af", "fa", "ps"], in: ["fa", "ps"], cx: ["af", "fa"], dv: ["af", "fa", "ps"] };
  for (const w of ["out", "off", "on", "in", "cx", "dv"]) {
    const e = E[w], o = w === "on" || w === "in" || w === "dv" ? oD : oO;
    if (!e) {
      // never told by any source, though the flight is over. Not counted when tracking began after it, or when the flight never got that far.
      const later = { out: r.at < (r.sD || dep0(f)), off: r.at < (r.sD || dep0(f)), on: 1, in: 1 }[w];
      if (!later || E.cx || (E.dv && (w === "on" || w === "in")) || !over || !(E.out || E.off || E.on || E.in) || (w === "in" && now < (when(E.on) || arr0(f)) + 45 * M)) continue;
      out.push({ w, at: w === "out" ? r.sD || 0 : w === "off" ? (r.sD || 0) + 1 : (r.sA || 0) + (w === "in" ? 1 : 0), st: "miss", who: "", t: T[w] + (w === "in" ? ", " + f.d : ""), sub: "No source reported it", val: "Missed", src: list({}, o, can[w]), note: "" });
      continue;
    }
    if (e.b) continue;                              // it had already happened when tracking started
    const h = when(e), lag = h ? Math.round((e.t - h) / M) : 0, late = h && e.t - h > LATE, ev = w !== "cx" && w !== "dv";
    if (h && h < r.at) continue;
    out.push({ w, at: e.t, st: late ? "late" : "ok", who: who(e.s), t: T[w] + (h && !late ? " " + hm(h, o) : w === "in" || (late && w === "on") ? ", " + f.d : ""), sub: late ? "At " + hm(h, o) + ", app knew " + hm(e.t, o) : "First: " + SN[who(e.s)], val: late ? long(lag) + " late" : "known " + hm(e.t, o),
      src: [...(ev ? [["Happened", h ? hm(h, o) : "no time given", h ? "" : "M"]] : []), ...list(e.s, o, can[w]), ...(w === "in" ? [] : note(w, e.t, 9e15, o))], note: "" });
  }
  // it left much later than the app was showing: the delay itself never reached the app
  { const h = when(E.out), v = r.V.dep && r.V.dep.v; if (h && v && !(E.out || {}).b && h - v >= LATE) out.push({ w: "gap", at: h - 1, st: "miss", who: "", t: "Left " + hm(h, oO) + ", app showed " + hm(v, oO), sub: "The delay was not reported before it left", val: "Missed", src: [["App showed", hm(v, oO), ""], ["Left", hm(h, oO), ""]], note: "" }); }
  return out.sort((a, b) => a.at - b.at);
}
const KIND = { dep: ["time change", "time changes"], gate: ["gate", "gates"], gateD: ["arrival gate", "arrival gates"], belt: ["belt", "belts"], out: ["pushback", "pushbacks"], off: ["takeoff", "takeoffs"], on: ["landing", "landings"], in: ["gate arrival", "gate arrivals"], cx: ["cancellation", "cancellations"], dv: ["diversion", "diversions"] };
export async function reportOf(st, uid, flights, now) {
  const F = [], first = {};
  for (const f of flights) {
    const r = await st.get(rk(f)); if (!r) continue;
    const rows = rowsOf(r, uid, now); F.push({ nm: nmOf(f), o: f.o, d: f.d, rows, over: isOver(r, f, now) });
    for (const q of rows) if (q.st !== "miss" && q.who) { const g = first[q.who] || (first[q.who] = { n: 0, k: {} }); g.n++; g.k[q.w] = (g.k[q.w] || 0) + 1; }
  }
  const all = F.flatMap((x) => x.rows), late = all.filter((q) => q.st === "late").length, miss = all.filter((q) => q.st === "miss").length;
  return { ok: true, route: routeOf(flights), day: flights.length ? dayT(flights[0].date) : "", n: all.length, late, miss, flights: F,
    first: Object.entries(first).sort((a, b) => b[1].n - a[1].n).map(([s, g]) => ({ s, name: SN[s], n: g.n, what: Object.entries(g.k).map(([w, n]) => (n > 1 ? n + " " : "") + KIND[w][n > 1 ? 1 : 0]).join(", ") })) };
}
const routeOf = (L) => { const o = []; for (const f of L) { if (o[o.length - 1] !== f.o) o.push(f.o); o.push(f.d); } return o; };
// how one flight ended, as minutes against its schedule. null = not known
function endOf(r, f, now) {
  if (!r) return { s: "?", left: null, land: null };
  const E = r.E, h = when(E.out) || when(E.off), a = when(E.on) || when(E.in), sD = r.sD || dep0(f), sA = r.sA || ms(f.arr);
  // the takeoff is not the departure: without a pushback time nothing is said about leaving late
  return { s: E.cx ? "x" : E.dv ? "dv" : E.on || E.in ? "arr" : E.off ? "air" : E.out ? "out" : "gnd", left: when(E.out) ? Math.round((h - sD) / M) : null, land: a && sA ? Math.round((a - sA) / M) : null };
}
const dT = (n, z) => (n == null ? ["Not known", "M"] : n >= 1 ? ["+" + long(n), "A"] : n <= -1 ? [long(-n) + " early", "G"] : [z || "On time", "G"]);
// the trips inside one saved list: a pause of more than a day starts another trip
export function split(L) { const S = L.slice().sort((a, b) => dep0(a) - dep0(b)), out = []; for (const f of S) { const c = out[out.length - 1]; if (c && dep0(f) - arr0(c[c.length - 1]) < DAY) c.push(f); else out.push([f]); } return out; }
export const listAll = async (st, now, before) => {
  const PAGE = 100, keys = [...(await st.list({ prefix: "hy:" }))].sort((a, b) => (a[0] < b[0] ? 1 : -1)).filter(([k]) => !before || k < before), some = keys.slice(0, PAGE), out = [];
  const names = {}; for (const e of some) if (!names[e[1].uid]) names[e[1].uid] = ((await st.get("u:" + e[1].uid)) || {}).name || e[1].name || "Removed person";
  for (const [k, e] of some) {
    const who = names[e.uid], base = { uid: e.uid, who };
    if (e.k === "p") {
      const live = !e.end; out.push({ ...base, id: k, k: "p", now: live, at: e.at, title: "Plane " + e.reg, sub: "watched plane", day: dayE(e.at), val: live ? ["Watching", "B"] : e.why === "landed" ? ["Landed", "G"] : e.why === "silent" ? ["No signal", "M"] : ["Ended", "M"],
        note: live ? "Since " + dayE(e.at) + ", " + hmE(e.at) + " ET." : "Watched " + hmE(e.at) + " to " + (dayE(e.at) === dayE(e.end) ? "" : dayE(e.end) + ", ") + hmE(e.end) + " ET.", cost: "Free plane signal only, 0 units" });
      continue;
    }
    let i = 0;
    for (const S of split(e.fl)) {
      const R = await Promise.all(S.map((f) => st.get(rk(f)))), X = S.map((f, j) => (f.rm ? { s: "rm" } : endOf(R[j], f, now))), kept = S.map((f, j) => j).filter((j) => !S[j].rm);
      const live = kept.some((j) => !isOver(R[j], S[j], now)) && !(e.k === "w" && e.end), z = kept[kept.length - 1], cur = kept.find((j) => !isOver(R[j], S[j], now)), c = live ? X[cur] : null, l = z === undefined ? null : X[z];
      const val = !l ? ["Removed", "M"] : live ? (c.s === "x" ? ["Cancelled", "R"] : c.s === "air" ? ["In the air", "B"] : c.s === "out" ? ["Left the gate", "B"] : c.s === "arr" ? ["Landed", "G"] : now > dep0(S[cur]) + 30 * M ? ["No update", "M"] : ["Upcoming", "B"]) : l.s === "x" ? ["Cancelled", "R"] : l.s === "dv" ? ["Diverted", "R"] : l.s === "arr" ? (l.land == null ? ["Landed", "G"] : dT(l.land, "Arrived on time")) : ["Not known", "M"];
      const un = R.reduce((n, r) => n + ((r && r.un) || 0), 0), fa = R.reduce((n, r) => n + ((r && r.fa) || 0), 0), w = e.k === "w", rep = !w && !live && kept.length && R.some(Boolean) ? await reportOf(st, e.uid, S.filter((f) => !f.rm), now) : null;
      out.push({ ...base, id: k + "#" + i++, k: e.k, now: live, at: dep0(S[0]), title: w ? nmOf(S[0]) + ", " + S[0].o + " \u203a " + S[0].d : routeOf(kept.length ? kept.map((j) => S[j]) : S).join(" \u203a "), sub: w ? "watched flight" : "trip", day: dayT(S[0].date), val,
        fl: S.map((f, j) => { const x = X[j]; return [nmOf(f), ...(x.s === "rm" ? [["Removed", "M"], ["", "M"]] : x.s === "x" ? [["Cancelled", "R"], ["", "M"]] : [x.left != null ? dT(x.left) : !isOver(R[j], f, now) && x.s === "gnd" ? ["Not yet", "M"] : dT(null), x.s === "dv" ? ["Diverted", "R"] : x.land != null ? dT(x.land) : !isOver(R[j], f, now) && x.s !== "arr" ? ["Not yet", "M"] : dT(null)])]; }),
        fol: w ? [] : e.fol || [], cost: un + " units" + (fa ? " \u00b7 FlightAware $" + (fa * 0.01).toFixed(2) + " est." : "") + (live ? " so far" : ""), ...(rep && rep.n ? { rep: { late: rep.late, miss: rep.miss } } : {}) });
    }
  }
  return { ok: true, since: dayE((await st.get("hy0")) || now), list: out.sort((a, b) => b.at - a.at), more: keys.length > PAGE ? some[some.length - 1][0] : "" };
};
// the report behind one entry of the list
export async function reportFor(st, id, now) {
  const [k, i] = String(id).split("#"), e = /^hy:/.test(k) ? await st.get(k) : null, S = e && e.k === "t" ? split(e.fl)[+i] : null;
  return S ? { ...(await reportOf(st, e.uid, S.filter((f) => !f.rm), now)), who: ((await st.get("u:" + e.uid)) || {}).name || e.name || "" } : null;
}
