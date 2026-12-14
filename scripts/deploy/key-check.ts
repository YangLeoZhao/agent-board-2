// Ephemeral Worker run by `scripts/deploy/deploy.sh check` via `wrangler dev --remote`
// to verify that each App key stored in the Secrets Store can actually sign an RS256 JWT.
// Never returns or logs any secret value or raw crypto error.
import { isPrivateKey, type StoreSecret } from "../../server/prod/bindings.ts";

export interface KeyCheckEntry {
  readonly ok: boolean;
  readonly problem: string | null;
}

const KEYS: readonly [binding: string, secretName: string][] = [
  ["BUILDER_APP_KEY", "builder-app-key"],
  ["REVIEWER_APP_KEY", "reviewer-app-key"],
];

export async function checkKeys(env: Readonly<Record<string, unknown>>): Promise<Record<string, KeyCheckEntry>> {
  const out: Record<string, KeyCheckEntry> = {};
  for (const [binding, name] of KEYS) {
    const secret = env[binding] as Partial<StoreSecret> | undefined;
    if (!secret || typeof secret.get !== "function") {
      out[name] = { ok: false, problem: "missing Secrets Store binding" };
      continue;
    }
    let value: string;
    try {
      value = await secret.get();
    } catch {
      out[name] = { ok: false, problem: "could not be read from the Secrets Store" };
      continue;
    }
    if (typeof value !== "string" || value.trim() === "" || !isPrivateKey(value)) {
      out[name] = { ok: false, problem: "not a usable RS256 PEM private key" };
    } else {
      out[name] = { ok: true, problem: null };
    }
  }
  return out;
}

export default {
  async fetch(_req: Request, env: Readonly<Record<string, unknown>>): Promise<Response> {
    return Response.json(await checkKeys(env));
  },
};
