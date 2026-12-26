// The Worker. It serves the status page (server/page.ts); every other request goes to
// the factory's one Durable Object, which answers
// the runner's calls (server/runner-api.ts), the doctor's and the checkers' (server/door-api.ts), GitHub's webhook (server/github/webhook.ts)
// and the owner's (server/owner.ts). An
// error thrown while answering is a 500: the runner asks again, and so may the owner,
// with the same Idempotency-Key.
import { factoryObject, type DurableState, type Wiring } from "./do.ts";
import { DoorApi } from "./door-api.ts";
import { Refused } from "./fresh.ts";
import { json } from "./http.ts";
import { logError, logged } from "./log.ts";
import { owner, type OwnerAuth } from "./owner.ts";
import { page } from "./page.ts";
import { onlyRecovery } from "./recovery.ts";
import { BindingError, bindings, forget, readSecrets } from "./prod/bindings.ts";
import { webhook } from "./prod/webhook.ts";
import { bundled, wiring } from "./prod/wiring.ts";
import { RunnerApi } from "./runner-api.ts";
import type { Sql } from "./sql.ts";

// An event is refused while an import runs (Factory.submit): a 503 that says so. No other refusal gets here.
function importing(err: unknown): Response {
  if (err instanceof Refused) return json(503, { error: err.refusals.join("; ") });
  throw err;
}

interface Namespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(req: Request): Promise<Response> };
}

// `secret` is the webhook's: every delivery is checked against it before anything is read.
export function worker<E extends { FACTORY: Namespace }>(
  wire: (env: E, db: Sql) => Wiring,
  auth: (env: E) => OwnerAuth,
  secret: (env: E) => () => Promise<string>,
) {
  class FactoryObject extends factoryObject(wire) {
    private readonly owner: OwnerAuth;
    private readonly runners: RunnerApi;
    private readonly door: DoorApi;
    private readonly secret: () => Promise<string>;

    constructor(ctx: DurableState, env: E) {
      super(ctx, env);
      this.owner = auth(env);
      this.runners = new RunnerApi(this.factory);
      this.door = new DoorApi(this.factory);
      this.secret = secret(env);
    }

    // An exception is printed with the method and the path, never the query, a header or the body.
    fetch(req: Request): Promise<Response> {
      const path = new URL(req.url).pathname;
      return logged(`${req.method} ${path}`, () => this.route(req, path).catch(importing));
    }

    // A database newer than the code answers GET /factory/recovery alone: everything else, /healthz too, is a 503.
    private route(req: Request, path: string): Promise<Response> {
      const refused = onlyRecovery(this.factory.tooNew, req.method, path);
      if (refused !== null) return Promise.resolve(refused);
      if (path === "/github/webhook") return this.webhook(req);
      if (path.startsWith("/doctor/") || path.startsWith("/checker/")) return this.door.handle(req);
      return path.startsWith("/runner/") ? this.runners.handle(req) : owner(this.factory, this.owner, req);
    }

    private async webhook(req: Request): Promise<Response> {
      return webhook(this.factory, await this.secret(), req);
    }
  }
  return {
    fetch: async (req: Request, env: E): Promise<Response> => (await page(req)) ?? env.FACTORY.get(env.FACTORY.idFromName("factory")).fetch(req),
    FactoryObject,
  };
}

// The deployed Worker: its bindings are wrangler.toml's, checked by server/prod/wiring.ts on
// every request and when the object starts. One that is missing or malformed is a 500 that
// names it, before anything else is served.
type Deployed = { FACTORY: Namespace } & Readonly<Record<string, unknown>>;

const deployed = worker<Deployed>(
  (env, db) => wiring(bindings(env), db, bundled()),
  (env) => bindings(env).owner,
  (env) => bindings(env).webhookSecret,
);

const refused = (err: unknown): Response | null => {
  const m = /binding [\w.]+: .*/.exec(err instanceof Error ? err.message : "")?.[0];
  return err instanceof BindingError || m !== undefined ? json(500, { error: m ?? (err as Error).message }) : null;
};

export default {
  async fetch(req: Request, env: Deployed): Promise<Response> {
    try {
      bindings(env);
      bundled();
      return await deployed.fetch(req, env);
    } catch (err) {
      // An error from the object (`remote`) was printed there, with the stack that matters.
      if ((err as { remote?: unknown } | null)?.remote !== true) logError("worker", err);
      const r = refused(err);
      if (r === null) throw err;
      return r;
    }
  },
};

export const FactoryObject = class extends deployed.FactoryObject {
  constructor(ctx: DurableState, env: Deployed) {
    forget(env); // before super, so the wiring, the owner, the webhook secret and readSecrets share one new Bindings
    try {
      super(ctx, env);
    } catch (err) {
      logError("object", err);
      throw err;
    }
    void ctx.blockConcurrencyWhile(() => logged("secrets", () => readSecrets(bindings(env))));
  }
};
