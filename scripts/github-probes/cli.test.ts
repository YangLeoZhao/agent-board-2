import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { cli } from "./cli.ts";
import { fakeGitHub } from "./fake-github.ts";
import type { Probe } from "./sandbox.ts";

const KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const ENV = { PROBE_BUILDER_APP_KEY: KEY, PROBE_REVIEWER_APP_KEY: KEY };
const probe = (name: string, status: "pass" | "fail" | "answered"): Probe => ({
  name,
  assumption: `${name}.`,
  run: async () => ({ status, observed: {} }),
});
const throws: Probe = {
  name: "e",
  assumption: "E.",
  run: () => Promise.reject(new Error("boom")),
};

let close: (() => Promise<void>) | null = null;
afterEach(async () => {
  await close?.();
  close = null;
});

async function io() {
  let n = 0;
  const gh = await fakeGitHub((req) =>
    req.path.endsWith("/access_tokens") ? { status: 201, body: { token: `v1.${n++}` } } : { status: 204 },
  );
  close = gh.close;
  const out = mkdtempSync(join(tmpdir(), "probes-cli-"));
  return { gh, out, io: { api: gh.url, out, log: () => {}, mask: () => {} } };
}

describe("cli", () => {
  test("exits 0 when every probe passed or answered", async () => {
    const { io: x } = await io();
    expect(await cli([], ENV, [probe("p", "pass"), probe("a", "answered")], x)).toBe(0);
  });

  test("exits 1 when a probe failed or threw", async () => {
    const { io: x } = await io();
    expect(await cli([], ENV, [probe("p", "pass"), probe("f", "fail")], x)).toBe(1);
    expect(await cli([], ENV, [probe("p", "pass"), throws], x)).toBe(1);
  });

  test("runs only the probe named on the command line", async () => {
    const { io: x, out } = await io();
    expect(await cli(["f"], ENV, [probe("p", "pass"), probe("f", "fail")], x)).toBe(1);
    expect(JSON.parse(readFileSync(join(out, "results.json"), "utf8")).results.map((r: { name: string }) => r.name)).toEqual(["f"]);
  });

  test("signs in to the sandbox's installations as the two Apps", async () => {
    const { io: x, gh } = await io();
    await cli([], ENV, [probe("p", "pass")], x);
    expect(gh.seen.filter((s) => s.path.endsWith("/access_tokens")).map((s) => [s.path, s.body])).toEqual([
      ["/app/installations/189734175/access_tokens", { repositories: ["factory-sandbox"] }],
      ["/app/installations/189738916/access_tokens", { repositories: ["factory-sandbox"] }],
    ]);
  });

  test("refuses to start without both keys", async () => {
    const { io: x, gh } = await io();
    await expect(cli([], { PROBE_REVIEWER_APP_KEY: KEY }, [probe("p", "pass")], x)).rejects.toThrow(/PROBE_BUILDER_APP_KEY is not set/);
    await expect(cli([], { PROBE_BUILDER_APP_KEY: KEY, PROBE_REVIEWER_APP_KEY: "" }, [probe("p", "pass")], x)).rejects.toThrow(
      /PROBE_REVIEWER_APP_KEY is not set/,
    );
    expect(gh.seen).toEqual([]);
  });
});
