// The deployed factory's ports, bound from wrangler.toml: GitHub through both Apps, the
// alert issues, the export to R2, the wall clock. The deployment's config (factory.deploy.json:
// factory.config.json with the sandbox repository in place of its placeholders) and the two prompts are
// bundled as text (wrangler.toml's Text rule), so their hashes are of the bytes the
// runner hashes on the Mac. The bindings are checked in ./bindings.ts.
import { createHash } from "node:crypto";
import { parseConfig } from "../../core/config.ts";
import type { Config, TicketRow } from "../../core/types.ts";
import type { Wiring } from "../do.ts";
import { r2Bucket } from "../export.ts";
import { GitHubAlerts } from "../github/alerts.ts";
import { AppAuth } from "../github/auth.ts";
import { GitHubAdapter } from "../github/calls.ts";
import { fileTexts } from "../github/files.ts";
import type { Sql } from "../sql.ts";
import { reviewOf, row } from "../store.ts";
import { BindingError, type App, type Bindings } from "./bindings.ts";
import { wallClock } from "./clock.ts";
// @ts-expect-error: TypeScript reads a .json import as JSON; wrangler.toml's Text rule bundles this one as its text.
import CONFIG from "../../factory.deploy.json";
import BUILD_PROMPT from "../../prompts/build.md";
import REVIEW_PROMPT from "../../prompts/review.md";
import SCHEMA from "../schema.sql";

export interface Texts {
  readonly config: string;
  readonly build: string;
  readonly review: string;
  readonly schema: string;
}

// The bundled files. factory.deploy.json must come as text: as parsed JSON its hash would not be the runner's.
export function bundled(): Texts {
  const texts = { config: CONFIG as unknown, build: BUILD_PROMPT, review: REVIEW_PROMPT, schema: SCHEMA };
  for (const [name, v] of Object.entries(texts)) {
    if (typeof v !== "string" || v === "") throw new BindingError(name, "not bundled as text: wrangler.toml's Text rule must name it");
  }
  return texts as Texts;
}

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

const PLACEHOLDER = /^owner\/name$|^<.*>$/;

export function config(raw: string): Config {
  const parsed = parseConfig(JSON.parse(raw));
  if (!parsed.ok) throw new BindingError("factory.deploy.json", parsed.errors.join("; "));
  const c = parsed.config;
  for (const [key, v] of [["repo.name", c.repo.name], ["alerts.repo", c.alerts.repo], ["alerts.mention", c.alerts.mention]] as const) {
    if (PLACEHOLDER.test(v)) throw new BindingError("factory.deploy.json", `${key} is still the placeholder ${v}`);
  }
  return c;
}

export function wiring(b: Bindings, db: Sql, t: Texts): Wiring {
  const c = config(t.config);
  const auth = (a: App) => new AppAuth({ appId: a.appId, installationId: a.installationId, privateKeyPem: a.key }, { clock: wallClock });
  const reviewerAuth = auth(b.reviewer);
  const [owner, repo] = c.repo.name.split("/") as [string, string];
  const github = new GitHubAdapter({
    owner, repo, defaultBranch: c.repo.main, requiredChecks: c.repo.required_checks,
    builderAuth: auth(b.builder), reviewerAuth, reviewerLogin: b.botLogin,
    prNumberForTicket: (id) => row<TicketRow>(db, "tickets", id)?.pr_number ?? null,
    reviewFindings: (job) => reviewOf(db, job),
  });
  const alerts = new GitHubAlerts({ auth: reviewerAuth, repo: c.alerts.repo, mention: c.alerts.mention, botLogin: b.botLogin });
  return {
    github,
    files: (sha, paths) => fileTexts(reviewerAuth, c.repo.name, sha, paths),
    alerts,
    recovery: { factoryRefs: () => github.factoryRefs(), openAlerts: () => alerts.openAlerts() },
    clock: wallClock,
    env: {
      config: c,
      prompts: { build: { file: "prompts/build.md", hash: sha256(t.build) }, review: { file: "prompts/review.md", hash: sha256(t.review) } },
    },
    schema: t.schema,
    config_hash: sha256(t.config),
    commit: b.commit,
    secret: b.webhookSecret, // read before the object starts (readSecrets): no new secret, no new binding
    export: { bucket: r2Bucket(b.exports) },
  };
}
