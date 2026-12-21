import { DurableObject } from "cloudflare:workers";
import { handle, cors } from "./core.js";

export class Store extends DurableObject {
  async fetch(req) {
    return handle(req, this.env, this.ctx.storage);
  }
}

export default {
  async scheduled(ev, env, ctx) {
    ctx.waitUntil(env.STORE.get(env.STORE.idFromName("main")).fetch(new Request("https://relay/cron", { headers: { "x-internal": env.OWNER_CODE || "" } })));
  },
  async fetch(req, env) {
    if (new URL(req.url).pathname === "/cron") return new Response("not found", { status: 404 });
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
    return env.STORE.get(env.STORE.idFromName("main")).fetch(req);
  },
};
