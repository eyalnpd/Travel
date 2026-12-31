// What the weather is right now at an airport: the airport's own report (METAR) from aviationweather.gov, open, free, no key.
// The report comes out about once an hour, so one look per airport every 10 minutes at most, shared by everyone, and never more than CAP a day.
const SRC = "https://aviationweather.gov/api/data/metar?format=json&ids=", CAP = 400, OK_MS = 10 * 60000, BAD_MS = 5 * 60000;
const num = (v) => (typeof v === "number" && isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && isFinite(+v) ? +v : null);
const mph = (kt) => (kt == null ? null : Math.round(kt * 1.15078));
export function parse(j, icao, now) {
  const m = (Array.isArray(j) ? j : []).filter((x) => x && x.icaoId === icao).sort((a, b) => (num(b.obsTime) || 0) - (num(a.obsTime) || 0))[0]; if (!m) return null;
  let t = num(m.obsTime); if (t == null) return null; if (t < 1e11) t *= 1000;
  const T = num(m.temp); if (T == null || t > now + 10 * 60000) return null;
  const L = Array.isArray(m.clouds) ? m.clouds.map((c) => ({ cover: String(c.cover || ""), base: num(c.base) })) : [];
  if (!L.length && m.cover) L.push({ cover: String(m.cover), base: null });
  return { t, f: Math.round(T * 9 / 5 + 32), w: mph(num(m.wspd)), g: mph(num(m.wgst)), x: m.wxString || "", v: m.visib == null || m.visib === "" ? null : String(m.visib).includes("+") ? 99 : num(m.visib), vv: num(m.vertVis), c: L, lat: num(m.lat), lon: num(m.lon) };
}
const BUSY = {};
export async function obs(st, ap, icao, now, get) {
  const k = "ob:" + ap, c = (await st.get(k)) || {};
  if (c.at && now - c.at < (c.bad ? BAD_MS : OK_MS)) return c.v || null;
  return BUSY[ap] ||= (async () => {
    try {
      const day = new Date(now).toISOString().slice(0, 10), n = (await st.get("obn")) || {}, used = n.day === day ? n.n : 0;
      if (used >= CAP) return c.v || null;
      if (n.day !== day) for (const [q, o] of await st.list({ prefix: "ob:" })) if (now - o.at > 864e5) await st.delete(q);
      await st.put("obn", { day, n: used + 1 });
      let v = null, code = 0;
      try { const r = await get(SRC + icao, { headers: { "User-Agent": "travel-status-relay", Accept: "application/json" } }); code = r.status; if (r.ok) v = parse(r.status === 204 ? [] : JSON.parse((await r.text()) || "[]"), icao, now); } catch (e) {}
      const o = v ? { at: now, v } : { at: now, bad: 1, v: c.v || null };
      await st.put(k, o); await st.put("obl", { at: now, ap, ok: !!v, status: code, reportAgeMin: v ? Math.round((now - v.t) / 60000) : null, today: used + 1 }); return o.v;
    } finally { delete BUSY[ap]; }
  })();
}
// The official airport forecast (TAF) for the phones, same source: it sends no permission for web pages to read it, so they ask here.
// It is written every few hours: one look per airport every 30 minutes at most, shared, never more than TAF_CAP a day. [] = this airport has none.
const TAF = "https://aviationweather.gov/api/data/taf?format=json&ids=", TAF_CAP = 400, TBUSY = {};
export function parseTaf(j, icao) {
  const m = (Array.isArray(j) ? j : []).find((x) => x && x.icaoId === icao); if (!m || !Array.isArray(m.fcsts)) return { f: [] };
  return { lat: num(m.lat), lon: num(m.lon), f: m.fcsts.filter((q) => num(q.timeFrom) && num(q.timeTo)).map((q) => ({ timeFrom: q.timeFrom, timeTo: q.timeTo, fcstChange: q.fcstChange || null, wspd: num(q.wspd), wgst: num(q.wgst), visib: q.visib == null || q.visib === "" ? null : q.visib, vertVis: num(q.vertVis), wxString: q.wxString || null, clouds: (q.clouds || []).map((c) => ({ cover: String(c.cover || ""), base: num(c.base) })) })) };
}
export async function taf(st, ap, icao, now, get) {
  const k = "tf:" + ap, c = (await st.get(k)) || {};
  if (c.at && now - c.at < (c.bad ? BAD_MS : 30 * 60000)) return c.v || null;
  return TBUSY[ap] ||= (async () => {
    try {
      const day = new Date(now).toISOString().slice(0, 10), n = (await st.get("tfn")) || {}, used = n.day === day ? n.n : 0, old = c.v && now - c.v.at < 3 * 36e5 ? c.v : null;
      if (used >= TAF_CAP) return old;
      if (n.day !== day) for (const [q, o] of await st.list({ prefix: "tf:" })) if (now - o.at > 864e5) await st.delete(q);
      await st.put("tfn", { day, n: used + 1 });
      let v = null, code = 0;
      try { const r = await get(TAF + icao, { headers: { "User-Agent": "travel-status-relay", Accept: "application/json" } }); code = r.status; if (r.ok) v = { at: now, ...parseTaf(r.status === 204 ? [] : JSON.parse((await r.text()) || "[]"), icao) }; } catch (e) {}
      const o = v ? { at: now, v } : { at: now, bad: 1, v: old };
      await st.put(k, o); await st.put("tfl", { at: now, ap, ok: !!v, status: code, parts: v ? v.f.length : null, today: used + 1 }); return o.v;
    } finally { delete TBUSY[ap]; }
  })();
}
