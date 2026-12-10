// deploy.sh's access-secrets, run with wrangler (npx) stubbed: all three settings go up in one
// `secret bulk`, or none does, checked by the Worker's own check. A version with only some of
// them, or one the Worker refuses, answers 500 on every route.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";

const stubs = mkdtempSync(join(tmpdir(), "deploy-stubs-"));
afterAll(() => rmSync(stubs, { recursive: true, force: true }));
const calls = join(stubs, "calls");
// npx records its arguments, and its standard input when it is not a terminal.
writeFileSync(join(stubs, "npx"), `#!/bin/sh\necho "$*" >>"${calls}"\n[ -t 0 ] || { cat >>"${calls}"; echo >>"${calls}"; }\n`, { mode: 0o755 });

function accessSecrets(answers: string[]) {
  writeFileSync(calls, "");
  const r = spawnSync("bash", [new URL("deploy.sh", import.meta.url).pathname, "access-secrets"], {
    encoding: "utf8", input: `${answers.join("\n")}\n`, env: { PATH: `${stubs}:${process.env.PATH}`, HOME: stubs },
  });
  return { status: r.status, stderr: r.stderr, calls: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) };
}

test("three good answers: one secret bulk with all three, then the listing", () => {
  const r = accessSecrets(["https://fake-team.cloudflareaccess.com", "fake-aud", "owner@example.com"]);
  expect(r.status).toBe(0);
  expect(r.calls).toEqual([
    "--yes wrangler@4.116.0 secret bulk",
    JSON.stringify({ ACCESS_ISSUER: "https://fake-team.cloudflareaccess.com", ACCESS_AUD: "fake-aud", OWNER_EMAIL: "owner@example.com" }),
    "--yes wrangler@4.116.0 secret list --format pretty",
  ]);
});

test("the check's own failure is shown, not hidden, and nothing is uploaded", () => {
  writeFileSync(join(stubs, "node"), "#!/bin/sh\necho 'node: bad option: --experimental-strip-types' >&2\nexit 9\n", { mode: 0o755 });
  try {
    const r = accessSecrets(["https://fake-team.cloudflareaccess.com", "fake-aud", "owner@example.com"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("deploy.sh: node: bad option: --experimental-strip-types");
    expect(r.calls).toEqual([]);
  } finally {
    rmSync(join(stubs, "node"));
  }
});

test.each([
  [["http://fake-team.cloudflareaccess.com", "fake-aud", "owner@example.com"], "ACCESS_ISSUER"],
  [["https://fake-team.cloudflareaccess.com", "", "owner@example.com"], "ACCESS_AUD"],
  [["https://fake-team.cloudflareaccess.com", "fake-aud", "owner"], "OWNER_EMAIL"],
  [["https://fake-team.cloudflareaccess.com", "fake-aud", "owner@example.com\u00a0"], "OWNER_EMAIL"],
  [["https://fake-team.cloudflareaccess.com", "fake\u00a0aud", "owner@example.com"], "ACCESS_AUD"],
])("a bad answer changes nothing: %j", (answers, name) => {
  const r = accessSecrets(answers);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain(`deploy.sh: binding ${name}: `);
  expect(r.stderr).toContain("nothing was changed");
  expect(r.calls).toEqual([]);
});
