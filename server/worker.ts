// The Worker. It serves the status page (server/page.ts); every other request goes to
// the factory's one Durable Object, which answers
// the runner's calls (server/runner-api.ts), GitHub's webhook (server/github/webhook.ts)
// and the owner's (server/owner.ts). An
// error thrown while answering is a 500: the runner asks again, and so may the owner,
// with the same Idempotency-Key.
import { factoryObject, type DurableState, type Wiring } from "./do.ts";
import { handleWebhook } from "./github/webhook.ts";
import { owner, type OwnerAuth } from "./owner.ts";
import { page } from "./page.ts";
import { BindingError, bindings, readSecrets } from "./prod/bindings.ts";
import { bundled, wiring } from "./prod/wiring.ts";
import { RunnerApi } from "./runner-api.ts";
import type { Sql } from "./sql.ts";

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
    private readonly secret: () => Promise<string>;

    constructor(ctx: DurableState, env: E) {
      super(ctx, env);
      this.owner = auth(env);
      this.runners = new RunnerApi(this.factory);
      this.secret = secret(env);
    }

    fetch(req: Request): Promise<Response> {
      const path = new URL(req.url).pathname;
      if (path === "/github/webhook") return this.webhook(req);
      return path.startsWith("/runner/") ? this.runners.handle(req) : owner(this.factory, this.owner, req);
    }

    // A delivery only says what to read now: a ticket's PR, main, or the alert issues.
    private async webhook(req: Request): Promise<Response> {
      const f = this.factory;
      const c = f.x.env.config;
      const res = await handleWebhook(req, {
        secret: await this.secret(), repoFullName: c.repo.name, alertsRepoFullName: c.alerts.repo, defaultBranch: c.repo.main,
        db: f.x.db, clock: f.x.clock,
        onMainPush: () => f.mainMoved(),
        onIssues: () => f.checkAlertsNow(),
      });
      await f.observeSoon(); // the tickets it made due (onTicketDue), and main
      return res;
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
  return err instanceof BindingError || m !== undefined ? Response.json({ error: m ?? (err as Error).message }, { status: 500 }) : null;
};

export default {
  async fetch(req: Request, env: Deployed): Promise<Response> {
    try {
      bindings(env);
      bundled();
      return await deployed.fetch(req, env);
    } catch (err) {
      const r = refused(err);
      if (r === null) throw err;
      return r;
    }
  },
};

export const FactoryObject = class extends deployed.FactoryObject {
  constructor(ctx: DurableState, env: Deployed) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(() => readSecrets(bindings(env)));
  }
};
