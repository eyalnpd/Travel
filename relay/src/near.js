// Planes around a phone (the Nearby tab). Free plane-signal feeds only, no units.
// The phone sends its place rounded to about half a mile, in the body of the request. It is used for this one question:
// never stored, never logged, never on the status page. What the feed heard stays in memory for 20 s, so a second tap costs nothing.
// Guards: one real question per person every 8 s, 60 a day per person, 300 a day for everyone, and the main feed is left
// alone once it has been asked LOL_MAX times today, so looking at the sky can never use up what a departure or landing needs.
const KEEP = 20000, GAP = 8000, PER = 60, ALL = 300, LOL_MAX = 200, NM = 10;
const FEEDS = [
  { id: "fi", name: "adsb.fi", url: (a, o) => "https://opendata.adsb.fi/api/v3/lat/" + a + "/lon/" + o + "/dist/" + NM },
  { id: "lol", name: "adsb.lol", url: (a, o) => "https://api.adsb.lol/v2/point/" + a + "/" + o + "/" + NM },
];
const num = (v) => (typeof v === "number" && isFinite(v) ? v : null);
const HAD = new Map(), LAST = new Map(), REST = {};
const H = { headers: { "User-Agent": "travel-status-relay", Accept: "application/json" } };
// only what the screen shows; planes on the ground and positions over a minute old are left out
export function pick(j) {
  return ((j && (j.ac || j.aircraft)) || []).filter((a) => a && num(a.lat) != null && num(a.lon) != null && num(a.alt_baro != null ? a.alt_baro : a.alt_geom) != null && (num(a.seen_pos) || 0) <= 60).slice(0, 300).map((a) => ({
    h: String(a.hex || "").slice(0, 8), cs: String(a.flight || "").trim().slice(0, 9), r: String(a.r || "").slice(0, 10), t: String(a.t || "").slice(0, 5), d: String(a.desc || "").slice(0, 50), la: a.lat, lo: a.lon,
    al: Math.round(num(a.alt_baro) != null ? a.alt_baro : a.alt_geom), gs: num(a.gs) == null ? null : Math.round(a.gs), tr: num(a.track) == null ? null : Math.round(a.track), vr: num(a.baro_rate) != null ? a.baro_rate : num(a.geom_rate), s: Math.round(num(a.seen_pos) || 0), m: (a.dbFlags & 1) ? 1 : 0 }));
}
export async function near(st, id, body, now, day, get, used) {
  const la = num(body && body.lat), lo = num(body && body.lon);
  if (la == null || lo == null || Math.abs(la) > 90 || Math.abs(lo) > 180) return { s: 400, o: { error: "place", message: "No location" } };
  const a = la.toFixed(2), o = lo.toFixed(2), k = a + "," + o, hit = HAD.get(k);
  if (hit && now - hit.at < KEEP) return { s: 200, o: hit };
  if (now - (LAST.get(id) || 0) < GAP) return { s: 429, o: { error: "soon", message: "Just scanned. Try again in a few seconds" } };
  const c = (await st.get("nrn")) || {}, by = c.day === day ? c.by || {} : {}, n = c.day === day ? c.n || 0 : 0;
  if ((by[id] || 0) >= PER || n >= ALL) return { s: 429, o: { error: "cap", message: "Daily limit of scans reached. Try again tomorrow" } };
  LAST.set(id, now); if (LAST.size > 200) LAST.clear();
  by[id] = (by[id] || 0) + 1; await st.put("nrn", { day, n: n + 1, by });
  const tried = {}; let out = null;
  for (const f of FEEDS) {
    if ((REST[f.id] || 0) > now || (f.id === "lol" && (used.lol || 0) >= LOL_MAX)) { tried[f.id] = "resting"; continue; }
    used[f.id] = (used[f.id] || 0) + 1;
    try {
      const r = await get(f.url(a, o), H); tried[f.id] = r.status;
      if (!r.ok) { REST[f.id] = now + (r.status === 429 ? 60000 : 2 * 60000); continue; }
      out = { at: now, src: f.name, ac: pick(await r.json()) }; break;
    } catch (e) { tried[f.id] = 0; }
  }
  await st.put("nrl", { at: now, ok: !!out, tried });
  if (!out) return { s: 502, o: { error: "feed", message: "The plane signal is not answering" } };
  for (const [q, v] of HAD) if (now - v.at > KEEP) HAD.delete(q);
  HAD.set(k, out); return { s: 200, o: out };
}
// Do the feeds answer this server at all? Asked at a fixed public place (Newark airport), 6 times, 3 minutes apart, once per round of checks.
export async function probe(st, now, get, used, round) {
  const p = (await st.get("nrp")) || {}; if (p.round === round && (p.n >= 6 || now - p.at < 170000)) return;
  const log = p.round === round ? p.log : [], x = {};
  for (const f of FEEDS) { used[f.id] = (used[f.id] || 0) + 1; try { const r = await get(f.url("40.69", "-74.17"), H); x[f.id] = r.ok ? "ok " + pick(await r.json()).length : r.status; } catch (e) { x[f.id] = 0; } }
  await st.put("nrp", { round, at: now, n: log.length + 1, log: [...log, x] });
}
export const nearInfo = async (st, day) => { const c = (await st.get("nrn")) || {}, p = (await st.get("nrp")) || {}; return { today: c.day === day ? c.n : 0, limit: ALL, last: (await st.get("nrl")) || null, serverCheck: p.log || null }; };
