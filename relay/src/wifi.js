// Wi-Fi on a United plane, by tail number. Source: the plane's own page on unitedstarlinktracker.com (open, free, no key; its robots.txt allows /fleet).
// One page per plane per day at most, shared by everyone, and never more than CAP pages a day. Anything the page does not say plainly is "unk".
const SRC = "https://unitedstarlinktracker.com/fleet/", CAP = 120, OK_MS = 24 * 36e5, BAD_MS = 2 * 36e5;
const plain = (s) => String(s).replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
export function parse(html, reg) {
  const i = html.indexOf('id="tail-answer"'); if (i < 0) return null;
  const sec = html.slice(i, html.indexOf("</section>", i)), a = plain(sec.slice(sec.indexOf(">") + 1)), all = plain(html.slice(i, i + 20000));
  if (!a.includes(reg)) return null;
  const has = (t) => a.includes(reg + " " + t), v = { kind: "unk" };
  const read = /Our check of united\.com read ([A-Z][A-Za-z ]{2,20}?) Wi-Fi\./.exec(a);
  if (/^Yes\b/.test(a) && has("has Starlink") && /united\.com has read Starlink/.test(a)) v.kind = "star";
  else if (/^(Yes|Probably)\b/.test(a)) v.kind = "maybe";
  else if (/^No\b(?! ?t yet)/.test(a) && !/^Not/.test(a) && has("does not have Starlink") && read) { v.kind = "reg"; v.sys = read[1]; }
  const d = /Settled reading [^,]{2,40}, as of ([A-Z][a-z]{2} \d{1,2}, \d{4})/.exec(all); if (d) v.asOf = d[1];
  const m = /<title>[^<]*United ([^<|·]{3,24}?)\s*(?:[|·][^<]*)?<\/title>/.exec(html); if (m) v.model = m[1].trim();
  return v;
}
let BUSY = {};
export async function wifi(st, reg, now, get) {
  const k = "wf:" + reg, c = await st.get(k);
  if (c && now - c.at < (c.bad ? BAD_MS : OK_MS)) return c.v;
  return BUSY[reg] ||= (async () => {
    try {
      const today = new Date(now).toISOString().slice(0, 10), n = (await st.get("wfn")) || {};
      if (n.day === today && n.n >= CAP) return c ? c.v : { kind: "unk" };
      await st.put("wfn", { day: today, n: (n.day === today ? n.n : 0) + 1 });
      let v = null, code = 0;
      try { const r = await get(SRC + reg, { headers: { accept: "text/html" } }); code = r.status; if (r.status === 404) v = { kind: "unk" }; else if (r.ok) v = parse(await r.text(), reg); } catch (e) {}
      const o = v ? { at: now, v } : { at: now, bad: 1, v: c && now - (c.good || c.at) < 7 * 864e5 && !c.bad ? c.v : { kind: "unk", err: 1 } };
      await st.put(k, o); await st.put("wfl", { at: now, ok: !!v, status: code }); return o.v;
    } finally { delete BUSY[reg]; }
  })();
}
