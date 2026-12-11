import { generateKeyPairSync } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { fakeGitHub } from "./fake-github.ts";
import { PROBES } from "./probes/index.ts";
import { type Config, type Result, runProbes, select } from "./run.ts";
import type { Probe } from "./sandbox.ts";
import { tempDir } from "../../core/test/temp.ts";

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

// `events` interleaves what was masked with the credential each request carried, in order.
async function harness(revokeFails: string | null = null) {
  let minted = 0;
  const events: string[] = [];
  const gh = await fakeGitHub((req) => {
    events.push(`request ${req.authorization}`);
    if (req.path.endsWith("/access_tokens")) return { status: 201, body: { token: token(++minted), permissions: {} } };
    if (req.path === "/installation/token" && req.authorization === `Bearer ${revokeFails}`)
      return { status: 500, body: { message: "revocation failed" } };
    if (req.method === "DELETE") return { status: 204 };
    return { status: 200, body: { echoed: req.authorization } };
  });
  close = gh.close;
  const out = tempDir("probes-");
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
    mask: (s) => {
      masked.push(s);
      events.push(`mask ${s}`);
    },
  };
  return { gh, cfg, out, lines, masked, events };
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
      `c-fails: fail {"n":2}`,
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

describe("runProbes, credentials and order", () => {
  test("signs each JWT with the time in seconds, a minute back", async () => {
    const { gh, cfg } = await harness();
    const now = Date.now() / 1000;
    await runProbes(cfg, [passes]);
    const jwt = gh.seen[0]!.authorization!.slice("Bearer ".length);
    const claims = JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString());
    expect(claims.iat).toBeGreaterThan(now - 65);
    expect(claims.iat).toBeLessThan(now - 55);
    expect(claims.exp - claims.iat).toBe(600);
  });

  test("a token minted by a probe is masked before use, scrubbed from what is written, and revoked", async () => {
    const { gh, cfg, out, masked, events } = await harness();
    const minting: Probe = {
      name: "m-mints",
      assumption: "M.",
      async run(ctx) {
        const m = await ctx.mint("builder", { repositories: ["r"], permissions: { contents: "read" } });
        return { status: "pass", observed: { echoed: (await m.rest.getRepo()).body.echoed } };
      },
    };
    const [result] = await runProbes(cfg, [minting]);
    expect(result!.observed).toEqual({ echoed: "Bearer [scrubbed]" });
    expect(readFileSync(join(out, "results.json"), "utf8")).not.toContain(token(3));
    expect(masked).toContain(token(3));
    const revoked = gh.seen.filter((s) => s.path === "/installation/token").map((s) => s.authorization);
    expect(revoked).toEqual([1, 2, 3].map((n) => `Bearer ${token(n)}`));
    // Every credential is masked before the first request that carries it.
    for (const secret of masked) {
      const first = events.indexOf(`request Bearer ${secret}`);
      expect(first === -1 || events.indexOf(`mask ${secret}`) < first, secret).toBe(true);
    }
  });

  test("a token from one probe is scrubbed from a later probe's output", async () => {
    const { cfg, out } = await harness();
    let earlier = "";
    const holds: Probe = {
      name: "h-holds",
      assumption: "H.",
      async run(ctx) {
        earlier = (await ctx.builder.getRepo()).body.echoed;
        return { status: "pass", observed: {} };
      },
    };
    const echoes: Probe = { name: "e-echoes", assumption: "E.", run: async () => ({ status: "pass", observed: { earlier } }) };
    const results = await runProbes(cfg, [holds, echoes]);
    expect(earlier).toBe(`Bearer ${token(1)}`);
    expect(results[1]!.observed).toEqual({ earlier: "Bearer [scrubbed]" });
    expect(readFileSync(join(out, "results.json"), "utf8")).not.toContain(token(1));
  });

  test("results.json holds each probe's result before the next probe starts", async () => {
    const { cfg, out } = await harness();
    const reads: Probe = {
      name: "r-reads",
      assumption: "R.",
      run: async () => ({
        status: "pass",
        observed: { before: JSON.parse(readFileSync(join(out, "results.json"), "utf8")).results.map((r: Result) => r.name) },
      }),
    };
    const results = await runProbes(cfg, [passes, fails, reads]);
    expect(results[2]!.observed).toEqual({ before: ["b-passes", "c-fails"] });
  });

  test("prints observed JSON for answered probes with secrets scrubbed", async () => {
    const { cfg, lines } = await harness();
    const answered: Probe = {
      name: "d-answers",
      assumption: "D.",
      async run(ctx) {
        const echoed = (await ctx.builder.getRepo()).body.echoed;
        return { status: "answered", observed: { ok: true, echoed } };
      },
    };
    await runProbes(cfg, [answered]);
    expect(lines).toEqual([`d-answers: answered {"ok":true,"echoed":"Bearer [scrubbed]"}`]);
  });

  test("cleanup runs last-registered first, and a failed revocation is recorded", async () => {
    const { cfg } = await harness(token(2));
    const order: string[] = [];
    const registers: Probe = {
      name: "o-orders",
      assumption: "O.",
      async run(ctx) {
        ctx.defer(async () => order.push("first registered"));
        ctx.defer(async () => order.push("second registered"));
        return { status: "pass", observed: {} };
      },
    };
    const [result] = await runProbes(cfg, [registers]);
    expect(order).toEqual(["second registered", "first registered"]);
    expect(result!.cleanup).toEqual([expect.stringMatching(/DELETE \/installation\/token answered 500, expected 204: .*revocation failed/)]);
  });
});

describe("select", () => {
  test("all, or one probe by name", () => {
    expect(select(PROBES, "all")).toEqual(PROBES);
    expect(select(PROBES, "09-rerun-failed-jobs").map((p) => p.name)).toEqual(["09-rerun-failed-jobs"]);
    expect(() => select(PROBES, "9")).toThrow(/no probe named 9; choose all or one of: 01-merge-names-head, /);
    expect(() => select(PROBES, "01")).toThrow(/no probe named 01;/);
  });
});

describe("the probes", () => {
  test("are seventeen, in order, each stating its assumption in one sentence", () => {
    expect(PROBES.map((p) => p.name.slice(0, 3))).toEqual(
      Array.from({ length: 17 }, (_, i) => `${String(i + 1).padStart(2, "0")}-`),
    );
    for (const p of PROBES) expect(p.assumption).toMatch(/^[^]+[^.]\.$/);
    for (const p of PROBES) expect(p.assumption).not.toMatch(/\. /);
  });
});
