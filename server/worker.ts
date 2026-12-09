// The Worker. It serves the status page (server/page.ts); every other request goes to
// the factory's one Durable Object, which answers
// the runner's calls (server/runner-api.ts) and the owner's (server/owner.ts). An
// error thrown while answering is a 500: the runner asks again, and so may the owner,
// with the same Idempotency-Key.
import { accessKeys } from "./auth.ts";
import { factoryObject, type DurableState, type Wiring } from "./do.ts";
import { owner, type OwnerAuth } from "./owner.ts";
import { page } from "./page.ts";
import { RunnerApi } from "./runner-api.ts";

interface Namespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(req: Request): Promise<Response> };
}

export function worker<E extends { FACTORY: Namespace }>(wire: (env: E) => Wiring, auth: (env: E) => OwnerAuth) {
  class FactoryObject extends factoryObject(wire) {
    private readonly owner: OwnerAuth;
    private readonly runners: RunnerApi;

    constructor(ctx: DurableState, env: E) {
      super(ctx, env);
      this.owner = auth(env);
      this.runners = new RunnerApi(this.factory);
    }

    fetch(req: Request): Promise<Response> {
      return new URL(req.url).pathname.startsWith("/runner/") ? this.runners.handle(req) : owner(this.factory, this.owner, req);
    }
  }
  return {
    fetch: async (req: Request, env: E): Promise<Response> => (await page(req)) ?? env.FACTORY.get(env.FACTORY.idFromName("factory")).fetch(req),
    FactoryObject,
  };
}

// The deployed Worker's bindings: the Access application of walkthrough step 3.5, and
// the SHA-256 of the owner's command-line token, as secrets.
interface Deployed {
  FACTORY: Namespace;
  ACCESS_ISSUER: string;
  ACCESS_AUD: string;
  OWNER_EMAIL: string;
  OWNER_TOKEN_HASH: string;
}

const deployed = worker<Deployed>(
  () => {
    throw new Error("server/worker.ts: GitHub, the alert channel and the clock are bound at deploy (issue 17)");
  },
  (env) => ({
    access: { issuer: env.ACCESS_ISSUER, audience: env.ACCESS_AUD, email: env.OWNER_EMAIL, keys: () => accessKeys(env.ACCESS_ISSUER, fetch) },
    token_hash: env.OWNER_TOKEN_HASH,
  }),
);

export default { fetch: deployed.fetch };
export const FactoryObject = deployed.FactoryObject;
