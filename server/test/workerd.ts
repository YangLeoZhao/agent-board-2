// The Worker of wrangler.toml's `main`, in workerd through miniflare, wired to fakes, for
// the tests that need the real thing: server/worker.test.ts and server/page.test.ts.
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, relative } from "node:path";
import type { Readable } from "node:stream";
import { Miniflare } from "miniflare";
import type { Config } from "../../core/types.ts";
import type { JsonWebKey } from "../auth.ts";
import type { OwnerAuth } from "../owner.ts";
import { SCHEMA } from "./harness.ts";
import { ENV } from "./world.ts";

export const ROOT = new URL("../..", import.meta.url).pathname;
const TOML = readFileSync(join(ROOT, "wrangler.toml"), "utf8");
// A key's value, in the first table at or after `section`.
export const toml = (key: string, section = ""): unknown =>
  JSON.parse(TOML.slice(TOML.indexOf(section)).match(new RegExp(`^${key} = (.*?)( #.*)?$`, "m"))![1]!);
export const MAIN = toml("main") as string;
const BINDINGS = "[[durable_objects.bindings]]";
export const CLASS = toml("class_name", BINDINGS) as string;

// The files wrangler bundles as text: its default globs, and those of wrangler.toml's Text rules.
const glob = (g: string): RegExp =>
  new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\//g, "(.*/)?").replace(/\*(?!\/\)\?)/g, "[^/]*")}$`);
export const TEXT: RegExp[] = [
  ...["**/*.txt", "**/*.html", "**/*.sql"],
  ...[...TOML.matchAll(/^\[\[rules\]\][^\n]*\ntype = "Text"\nglobs = (\[.*\])$/gm)].flatMap((m) => JSON.parse(m[1]!) as string[]),
].map(glob);

export type Module = { type: "ESModule" | "Text"; path: string; contents: string };

// A module and everything it imports: TypeScript with its types stripped, text files as Text.
export function modules(path: string, out = new Map<string, Module>()): Module[] {
  const raw = readFileSync(join(ROOT, path), "utf8");
  if (TEXT.some((t) => t.test(path))) {
    out.set(path, { type: "Text", path: join(ROOT, path), contents: raw });
    return [...out.values()];
  }
  const js = stripTypeScriptTypes(raw);
  out.set(path, { type: "ESModule", path: join(ROOT, path), contents: js });
  for (const [, spec] of js.matchAll(/from "(\.{1,2}\/[^"]+)"/g)) {
    const dep = relative(ROOT, join(ROOT, dirname(path), spec!));
    if (!out.has(dep)) modules(dep, out);
  }
  return [...out.values()];
}

export const WORKERD_CONFIG_HASH = "c".repeat(64);
export const WORKERD_SECRET = "fake-recovery-secret"; // what proves a point to go back to (server/recovery.ts)

// The Worker as `main` builds it, wired to fakes, with one more path to feed the object an event.
const entry = (now: number) => `
import { worker } from "./${MAIN}";
let now = ${now};
const unused = () => Promise.reject(new Error("not called here"));
const w = worker(
  (env) => ({
    github: {
      observePr: unused, observeMain: unused, mergePr: unused, updateBranch: unused, rerunCi: unused, postStatus: unused, changedLines: unused,
      mintToken: (kind) => Promise.resolve({ token: "gh-" + kind, expires: now + 3600000 }),
    },
    alerts: { notify: unused },
    clock: { now: () => now },
    env: { config: env.CONFIG, prompts: env.PROMPTS },
    schema: env.SCHEMA,
    config_hash: ${JSON.stringify(WORKERD_CONFIG_HASH)},
    commit: env.COMMIT ?? null,
    secret: () => Promise.resolve(${JSON.stringify(WORKERD_SECRET)}),
  }),
  (env) => ({ access: { issuer: env.ISSUER, audience: env.AUDIENCE, email: env.EMAIL, keys: async () => env.KEYS }, token_hash: env.OWNER_HASH }),
  () => () => Promise.resolve("fake-webhook-secret"),
);
export default { fetch: w.fetch };
export class ${CLASS} extends w.FactoryObject {
  async fetch(req) {
    if (new URL(req.url).pathname !== "/test/submit") return super.fetch(req);
    now += 1000;
    return Response.json(await this.factory.submit({ ts: now, ...(await req.json()) }));
  }
}
`;

export interface WorkerOptions {
  readonly now: number; // the virtual clock's start
  readonly auth: OwnerAuth;
  readonly keys: JsonWebKey[]; // Access's signing keys
  readonly tmp: string; // miniflare makes its own directory in here, and removes it without waiting
  readonly listen?: boolean; // on 127.0.0.1, at a free port, for a browser
  readonly config?: Config;
  readonly commit?: string | null;
  readonly stderr?: (text: string) => void; // what workerd prints there, in pieces as they arrive
  readonly persist?: string; // a directory for the object's database, kept from one start to the next
}

// Both streams are read, or workerd may stall on a full pipe.
export const stdio = (stderr: (text: string) => void) => ({
  handleRuntimeStdio: (out: Readable, err: Readable) => {
    out.resume();
    err.setEncoding("utf8").on("data", stderr);
  },
});

export function startWorker(o: WorkerOptions): Miniflare {
  const outer = process.env.TMPDIR;
  process.env.TMPDIR = o.tmp;
  try {
    return new Miniflare({
      modules: [{ type: "ESModule", path: join(ROOT, "entry.js"), contents: entry(o.now) }, ...modules(MAIN)],
      modulesRoot: ROOT,
      compatibilityDate: toml("compatibility_date") as string,
      compatibilityFlags: toml("compatibility_flags") as string[],
      durableObjects: { [toml("name", BINDINGS) as string]: { className: CLASS, useSQLite: true } },
      bindings: {
        CONFIG: o.config ?? ENV.config, PROMPTS: ENV.prompts, SCHEMA, KEYS: o.keys, OWNER_HASH: o.auth.token_hash,
        ISSUER: o.auth.access!.issuer, AUDIENCE: o.auth.access!.audience, EMAIL: o.auth.access!.email,
        ...(o.commit !== undefined ? { COMMIT: o.commit } : {}),
      },
      ...(o.persist !== undefined ? { durableObjectsPersist: o.persist } : {}),
      ...(o.listen === true ? { host: "127.0.0.1", port: 0 } : {}),
      ...(o.stderr !== undefined ? stdio(o.stderr) : {}),
    });
  } finally {
    if (outer === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = outer;
  }
}
