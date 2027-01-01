// Planes around a phone (the Nearby tab). Free plane-signal feeds only, no units.
// The feeds refuse this server's shared address (checked 2027-01-01: 403 and 429), so a short job on GitHub (nearby.yml) asks them,
// the same way the signal feeder does. The job proves who it is with GitHub's own signed token.
// The phone sends its place rounded to about half a mile, in the body of the request. It is handed to that job only, over its signed
// connection, and kept in memory only until the answer is in (a minute at most): never stored, never logged, never on the status page.
// What was heard stays in memory for 20 s, so a second tap costs nothing.
// Guards: one scan per person every 8 s, 60 a day per person, 300 a day for everyone.
const KEEP = 20000, GAP = 8000, PER = 60, ALL = 300, WAIT = 75000;
const num = (v) => (typeof v === "number" && isFinite(v) ? v : null), str = (v, n) => String(v == null ? "" : v).trim().slice(0, n);
const HAD = new Map(), LAST = new Map(), WANT = new Map();
const sweep = (now) => { for (const [k, v] of HAD) if (now - v.at > KEEP) HAD.delete(k); for (const [k, v] of WANT) if (now - v.at > WAIT) WANT.delete(k); };
// only what the screen shows; planes on the ground and positions over a minute old are left out
export function pick(list) {
  return (Array.isArray(list) ? list : []).filter((a) => a && num(a.lat) != null && num(a.lon) != null && num(a.alt) != null && (num(a.seen) || 0) <= 60).slice(0, 300).map((a) => {
    const R = Array.isArray(a.route) && a.route.length === 4 ? a.route.map((x) => str(x, 40)) : null;
    return { h: str(a.hex, 8), cs: str(a.cs, 9), r: str(a.reg, 10), t: str(a.type, 5), d: str(a.desc, 50), la: a.lat, lo: a.lon, al: Math.round(a.alt), gs: num(a.gs) == null ? null : Math.round(a.gs), tr: num(a.track) == null ? null : Math.round(a.track), vr: num(a.vr), s: Math.round(num(a.seen) || 0), m: a.mil ? 1 : 0, rt: R && R.every(Boolean) ? R : null };
  });
}
export async function near(st, id, body, now, day, start) {
  const la = num(body && body.lat), lo = num(body && body.lon), no = (s, error, message) => ({ s, o: { error, message } });
  if (la == null || lo == null || Math.abs(la) > 90 || Math.abs(lo) > 180) return no(400, "place", "No location");
  sweep(now);
  const k = la.toFixed(2) + "," + lo.toFixed(2), hit = HAD.get(k), w = WANT.get(k);
  if (hit) return { s: 200, o: hit };
  if (w && w.bad) { if (body.poll) return no(502, "feed", "The plane signal is not answering"); WANT.delete(k); }
  else if (w) return { s: 200, o: { wait: true } };
  if (body.poll) return no(502, "feed", "The plane signal is not answering");
  if (now - (LAST.get(id) || 0) < GAP) return no(429, "soon", "Just scanned. Try again in a few seconds");
  const c = (await st.get("nrn")) || {}, by = c.day === day ? c.by || {} : {}, n = c.day === day ? c.n || 0 : 0;
  if ((by[id] || 0) >= PER || n >= ALL) return no(429, "cap", "Daily limit of scans reached. Try again tomorrow");
  if (LAST.size > 200) LAST.clear(); LAST.set(id, now);
  by[id] = (by[id] || 0) + 1; await st.put("nrn", { day, n: n + 1, by });
  WANT.set(k, { at: now });
  const s = await start(); if (s === 204) return { s: 200, o: { wait: true } };
  WANT.delete(k); await st.put("nrl", { at: now, ok: false, start: s }); return no(502, "feed", "The plane signal is not answering");
}
// for the job only (the caller has checked its token)
export const wanted = (now) => { sweep(now); return [...WANT].filter(([, v]) => !v.bad).map(([k]) => k).slice(0, 6); };
export async function heard(st, body, now) {
  sweep(now); let n = 0;
  for (const [k, v] of Object.entries((body && body.cells) || {})) {
    const w = WANT.get(k); if (!w) continue; n++;
    if (v && Array.isArray(v.ac)) { HAD.set(k, { at: now - Math.min(30000, Math.max(0, (num(v.age) || 0) * 1000)), src: str(v.src, 20), ac: pick(v.ac) }); WANT.delete(k); } else w.bad = 1;
    await st.put("nrl", { at: now, ok: !w.bad, tookS: Math.round((now - w.at) / 1000), tried: v && v.tried ? Object.fromEntries(Object.entries(v.tried).slice(0, 4).map(([q, x]) => [str(q, 10), num(x)])) : null });
  }
  return n;
}
export const nearInfo = async (st, day) => { const c = (await st.get("nrn")) || {}; return { today: c.day === day ? c.n : 0, limit: ALL, last: (await st.get("nrl")) || null }; };
