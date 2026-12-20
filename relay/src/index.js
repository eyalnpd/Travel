import { DurableObject } from "cloudflare:workers";
import { handle, cors } from "./core.js";

export class Store extends DurableObject {
  async fetch(req) {
    return handle(req, this.env, this.ctx.storage);
  }
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
    return env.STORE.get(env.STORE.idFromName("main")).fetch(req);
  },
};
