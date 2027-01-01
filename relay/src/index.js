import { DurableObject } from "cloudflare:workers";
import { handle, cors } from "./core.js";
import { gate, passed, count, down } from "./guard.js";

export class Store extends DurableObject {
  async fetch(req) {
    const n = await count(this.ctx.storage, req, Date.now());
    const r = await handle(req, this.env, this.ctx.storage), headers = new Headers(r.headers); headers.set("x-day-n", String(n));
    return new Response(r.body, { status: r.status, headers });
  }
}

export default {
  async scheduled(ev, env, ctx) {
    ctx.waitUntil(env.STORE.get(env.STORE.idFromName("main")).fetch(new Request("https://relay/cron", { headers: { "x-internal": env.OWNER_CODE || "" } })));
  },
  async fetch(req, env) {
    if (new URL(req.url).pathname === "/cron") return new Response("not found", { status: 404 });
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
    const stop = gate(req, Date.now()); if (stop) return stop;
    // An error that is not caught ends this copy of the Worker, and with it the guard's memory. The app shows Offline for this answer.
    try { return passed(req, await env.STORE.get(env.STORE.idFromName("main")).fetch(req), Date.now()); }
    catch (e) { return down(e, Date.now()); }
  },
};
