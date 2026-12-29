// The drill's Worker (T319): `worker(...)` of server/worker.ts, the server's own code, which scripts/deploy/drill.ts
// deploys as agent-board-2-drill with a database of its own. It has no GitHub (every call refuses), no runner, no
// bucket and no secret: its alerts are taken for sent and closed (an open one would stand against a fresh start), and
// its backups go to its own memory, which a fresh start needs to archive the log. Its variables, from `--var`:
//   BUILD_COMMIT      the drill's made-up commit
//   DRILL_TOKEN_HASH  SHA-256 of the token made for this drill: the owner's sign-in, and the secret that proves its points
//   DRILL_NEXT=1      the newer code: one migration more
//   DRILL_DEAD=1      it answers a 500 to everything
import { createHash } from "node:crypto";
import type { AlertPort, GitHubPort } from "../../core/ports.ts";
import type { Wiring } from "../../server/do.ts";
import type { ObjectBucket } from "../../server/export.ts";
import { json } from "../../server/http.ts";
import { LATEST_MIGRATION, MIGRATIONS, type Migration } from "../../server/migrations.ts";
import { wallClock } from "../../server/prod/clock.ts";
import { bundled, config } from "../../server/prod/wiring.ts";
import { worker } from "../../server/worker.ts";

interface Namespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(req: Request): Promise<Response> };
}

export interface DrillEnv {
  readonly FACTORY: Namespace;
  readonly BUILD_COMMIT?: unknown;
  readonly DRILL_TOKEN_HASH?: unknown;
  readonly DRILL_NEXT?: unknown;
  readonly DRILL_DEAD?: unknown;
}

// What the newer code adds: a table, in its migration and in its schema.
const NEXT_TABLE = "CREATE TABLE drill_next (id INTEGER PRIMARY KEY)";
export const NEXT_MIGRATION: Migration = { version: LATEST_MIGRATION + 1, description: "the drill's newer code (scripts/deploy/drill-worker.ts)", statements: [NEXT_TABLE] };

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const hashOf = (env: DrillEnv): string | null =>
  typeof env.DRILL_TOKEN_HASH === "string" && /^[0-9a-f]{64}$/.test(env.DRILL_TOKEN_HASH) ? env.DRILL_TOKEN_HASH : null;

const refuse = (): Promise<never> => Promise.reject(new Error("the drill has no GitHub"));
const github: GitHubPort = {
  observePr: refuse, observeMain: refuse, mergePr: refuse, updateBranch: refuse, rerunCi: refuse, postStatus: refuse, changedLines: refuse, mintToken: refuse,
};
const alerts: AlertPort = {
  notify: async (fault) => ({ issue_number: fault.issue_number ?? fault.id }),
  isClosed: async () => true,
};

// The isolate's memory: gone when it ends, as the drill's backups may be.
const objects = new Map<string, string>();
const bucket: ObjectBucket = {
  get: async (key) => objects.get(key) ?? null,
  put: async (key, body) => void objects.set(key, body),
  delete: async (key) => void objects.delete(key),
  list: async (prefix) => [...objects.keys()].filter((k) => k.startsWith(prefix)).sort(),
};

function wire(env: DrillEnv): Wiring {
  const t = bundled();
  const next = env.DRILL_NEXT === "1";
  const secret = hashOf(env);
  return {
    github,
    alerts,
    clock: wallClock,
    env: {
      config: config(t.config),
      prompts: { build: { file: "prompts/build.md", hash: sha256(t.build) }, review: { file: "prompts/review.md", hash: sha256(t.review) } },
    },
    schema: next ? `${t.schema}\n${NEXT_TABLE};\n` : t.schema,
    migrations: next ? [...MIGRATIONS, NEXT_MIGRATION] : MIGRATIONS,
    config_hash: sha256(t.config),
    commit: typeof env.BUILD_COMMIT === "string" ? env.BUILD_COMMIT : null,
    ...(secret === null ? {} : { secret: async () => secret }),
    export: { bucket },
  };
}

const drill = worker<DrillEnv>(
  wire,
  (env) => ({ access: null, token_hash: hashOf(env) ?? "" }),
  () => () => Promise.reject(new Error("the drill has no webhook secret")),
);

export default {
  async fetch(req: Request, env: DrillEnv): Promise<Response> {
    if (env.DRILL_DEAD === "1") return new Response("the drill's dead Worker", { status: 500 });
    if (hashOf(env) === null) return json(500, { error: "binding DRILL_TOKEN_HASH: missing" });
    return drill.fetch(req, env);
  },
};

export const FactoryObject = drill.FactoryObject;
