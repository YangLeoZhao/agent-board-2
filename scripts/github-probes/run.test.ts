import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { fakeGitHub } from "./fake-github.ts";
import { PROBES } from "./probes/index.ts";
import { type Config, runProbes, select } from "./run.ts";
import type { Probe } from "./sandbox.ts";

const key = () => generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const KEYS = { builder: key(), reviewer: key() };
// Shaped like GitHub's older installation tokens, which no pattern in scrub.ts catches: only the run's
// own record of what it minted can remove them.
const token = (n: number) => `v1.${String(n).padStart(40, "0")}`;

let close: (() => Promise<void>) | null = null;
afterEach(async () => {
  await close?.();
  close = null;
});

async function harness() {
  let minted = 0;
  const gh = await fakeGitHub((req) => {
    if (req.path.endsWith("/access_tokens")) return { status: 201, body: { token: token(++minted), permissions: {} } };
    if (req.method === "DELETE") return { status: 204 };
    return { status: 200, body: { echoed: req.authorization } };
  });
  close = gh.close;
  const out = mkdtempSync(join(tmpdir(), "probes-"));
  const lines: string[] = [];
  const masked: string[] = [];
  const cfg: Config = {
    api: gh.url,
    repo: "o/r",
    run: "x",
    apps: {
      builder: { name: "builder", id: "1", installation: "11", key: KEYS.builder },
      reviewer: { name: "reviewer", id: "2", installation: "22", key: KEYS.reviewer },
    },
    out,
    log: (l) => lines.push(l),
    mask: (s) => masked.push(s),
  };
  return { gh, cfg, out, lines, masked };
}

const throws: Probe = {
  name: "a-throws",
  assumption: "A.",
  async run(ctx) {
    ctx.defer(() => ctx.builder.deleteBranch("probe/x/a"));
    ctx.defer(() => Promise.reject(new Error("a cleanup step failed")));
    const echoed = (await ctx.builder.getRepo()).body.echoed;
    throw new Error(`boom, holding ${echoed}`);
  },
};
const passes: Probe = { name: "b-passes", assumption: "B.", run: async () => ({ status: "pass", observed: { n: 1 } }) };
const fails: Probe = { name: "c-fails", assumption: "C.", run: async () => ({ status: "fail", observed: { n: 2 } }) };

describe("runProbes", () => {
  test("a probe that throws is recorded with its error, cleaned up, and does not stop the others", async () => {
    const { gh, cfg, out, lines } = await harness();
    const results = await runProbes(cfg, [throws, passes, fails]);

    expect(results.map((r) => [r.name, r.status])).toEqual([
      ["a-throws", "error"],
      ["b-passes", "pass"],
      ["c-fails", "fail"],
    ]);
    expect(results[0]!.error).toBe("boom, holding Bearer [scrubbed]");
    expect(results[0]!.cleanup).toEqual(["a cleanup step failed"]);
    expect(results[1]!.observed).toEqual({ n: 1 });
    expect(JSON.parse(readFileSync(join(out, "results.json"), "utf8"))).toEqual({ repo: "o/r", run: "x", results });
    expect(lines).toEqual([
      "a-throws: error (boom, holding Bearer [scrubbed]; a cleanup step failed)",
      "b-passes: pass",
      "c-fails: fail",
    ]);

    // The first probe's cleanup ran after it threw, then both of its tokens were revoked.
    const first = gh.seen.slice(0, 6).map((s) => `${s.method} ${s.path} ${s.authorization?.slice(7, 11)}`);
    expect(first).toEqual([
      "POST /app/installations/11/access_tokens eyJh",
      "POST /app/installations/22/access_tokens eyJh",
      "GET /repos/o/r v1.0",
      "DELETE /repos/o/r/git/refs/heads/probe/x/a v1.0",
      "DELETE /installation/token v1.0",
      "DELETE /installation/token v1.0",
    ]);
    const revoked = gh.seen.filter((s) => s.path === "/installation/token").map((s) => s.authorization);
    expect(revoked).toEqual([1, 2, 3, 4, 5, 6].map((n) => `Bearer ${token(n)}`));
  });

  test("tokens are masked, and no token or key reaches results.json or a fixture", async () => {
    const { cfg, out, masked } = await harness();
    await runProbes(cfg, [throws, passes]);

    expect(masked.filter((s) => s.startsWith("v1."))).toEqual([1, 2, 3, 4].map(token));
    expect(masked.filter((s) => s.startsWith("eyJ"))).toHaveLength(4);
    const files = ["results.json", ...readdirSync(join(out, "fixtures")).map((f) => join("fixtures", f))];
    expect(files.sort()).toEqual(["fixtures/a-throws.json", "fixtures/b-passes.json", "results.json"]);
    const written = files.map((f) => readFileSync(join(out, f), "utf8")).join("\n");
    for (const secret of [...masked, KEYS.builder, KEYS.reviewer]) expect(written).not.toContain(secret);
    expect(written).not.toMatch(/BEGIN RSA PRIVATE KEY/);

    const fixture = JSON.parse(readFileSync(join(out, "fixtures/a-throws.json"), "utf8"));
    expect(fixture[0]).toMatchObject({
      as: "builder",
      method: "POST",
      path: "/app/installations/11/access_tokens",
      request: { repositories: ["r"] },
      status: 201,
      response: { token: "[scrubbed]", permissions: {} },
    });
  });
});

describe("select", () => {
  test("all, or one probe by name", () => {
    expect(select(PROBES, "all")).toEqual(PROBES);
    expect(select(PROBES, "09-rerun-failed-jobs").map((p) => p.name)).toEqual(["09-rerun-failed-jobs"]);
    expect(() => select(PROBES, "9")).toThrow(/no probe named 9; choose all or one of: 01-merge-names-head, /);
  });
});

describe("the probes", () => {
  test("are fourteen, in order, each stating its assumption in one sentence", () => {
    expect(PROBES.map((p) => p.name.slice(0, 3))).toEqual(
      Array.from({ length: 14 }, (_, i) => `${String(i + 1).padStart(2, "0")}-`),
    );
    for (const p of PROBES) expect(p.assumption).toMatch(/^[^]+[^.]\.$/);
    for (const p of PROBES) expect(p.assumption).not.toMatch(/\. /);
  });
});
