// deploy.sh's access-secrets, run with wrangler (npx) stubbed: all three settings go up in one
// `secret bulk`, or none does, checked by the Worker's own check. A version with only some of
// them, or one the Worker refuses, answers 500 on every route.
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";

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

describe("deploy.sh check verifies App key usability without printing keys (#188)", () => {
  const pkcs1 = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
  const pkcs8 = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
  const keyCheckPath = new URL("key-check.ts", import.meta.url).pathname;

  function runCheck(builderPem: string, reviewerPem: string) {
    const dir = mkdtempSync(join(tmpdir(), "deploy-check-"));
    try {
      const secretsFile = join(dir, "secrets.json");
      writeFileSync(secretsFile, JSON.stringify({ BUILDER_APP_KEY: builderPem, REVIEWER_APP_KEY: reviewerPem }));
      const serverJs = join(dir, "serve.mjs");
      writeFileSync(serverJs, `
        import { readFileSync } from "node:fs";
        import { createServer } from "node:http";
        import { checkKeys } from ${JSON.stringify(keyCheckPath)};
        const raw = JSON.parse(readFileSync(${JSON.stringify(secretsFile)}, "utf8"));
        const env = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, { get: () => Promise.resolve(v) }]));
        const port = Number(process.argv[2]);
        const s = createServer(async (_req, res) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(await checkKeys(env)));
        });
        s.listen(port, "127.0.0.1");
        process.on("SIGTERM", () => { s.close(); process.exit(0); });
      `);
      writeFileSync(join(dir, "npx"), `#!/usr/bin/env bash
set -euo pipefail
shift 2 # --yes wrangler@4.116.0
case "$1" in
  whoami) echo "fake-account" ;;
  secrets-store)
    if [[ "$2" == "store" ]]; then echo "48b25ee5db2542d68880929100d0aba7"; else printf "builder-app-key\\nreviewer-app-key\\nfactory-webhook-secret\\n"; fi
    ;;
  dev)
    port=""
    while [[ $# -gt 0 ]]; do
      if [[ "$1" == "--port" ]]; then port="$2"; shift 2; else shift; fi
    done
    exec ${JSON.stringify(process.execPath)} --experimental-strip-types --no-warnings ${JSON.stringify(serverJs)} "$port"
    ;;
esac
`, { mode: 0o755 });
      const r = spawnSync("bash", [new URL("deploy.sh", import.meta.url).pathname, "check"], {
        encoding: "utf8",
        env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir },
      });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  function assertNoKeyLeaked(output: string, pem: string) {
    const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
    expect(output).not.toContain("PRIVATE KEY");
    if (body.length >= 24) expect(output).not.toContain(body.slice(0, 24));
  }

  test("accepts fake PKCS#1 and CRLF keys", () => {
    const crlf = pkcs8.replace(/\n/g, "\r\n");
    const r = runCheck(pkcs1, crlf);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("deploy.sh: usable builder-app-key");
    expect(r.stdout).toContain("deploy.sh: usable reviewer-app-key");
    assertNoKeyLeaked(r.stdout + r.stderr, pkcs1);
    assertNoKeyLeaked(r.stdout + r.stderr, crlf);
  });

  test.each([
    ["quoted double paste", `"${pkcs8}"`, pkcs8, "builder-app-key"],
    ["quoted single paste", `'${pkcs8}'`, pkcs8, "builder-app-key"],
    ["JSON-quoted paste with escaped newlines", JSON.stringify(pkcs8), pkcs8, "builder-app-key"],
    ["truncated value", pkcs8, pkcs8.slice(0, 200), "reviewer-app-key"],
  ])("reports an unusable %s by name without printing it", (_, builderPem, reviewerPem, badName) => {
    const r = runCheck(builderPem, reviewerPem);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(`deploy.sh: UNUSABLE ${badName}: `);
    assertNoKeyLeaked(r.stdout + r.stderr, builderPem);
    assertNoKeyLeaked(r.stdout + r.stderr, reviewerPem);
  });

  test.each([
    ["empty object", {}, ["builder-app-key", "reviewer-app-key"]],
    ["missing reviewer-app-key row", { "builder-app-key": { ok: true, problem: null } }, ["reviewer-app-key"]],
  ])("fails when key-check response is incomplete (%s)", (_, body, missingNames) => {
    const dir = mkdtempSync(join(tmpdir(), "deploy-check-incomplete-"));
    try {
      const serverJs = join(dir, "serve.mjs");
      writeFileSync(serverJs, `
        import { createServer } from "node:http";
        const port = Number(process.argv[2]);
        const s = createServer((_req, res) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(${JSON.stringify(JSON.stringify(body))});
        });
        s.listen(port, "127.0.0.1");
        process.on("SIGTERM", () => { s.close(); process.exit(0); });
      `);
      writeFileSync(join(dir, "npx"), `#!/usr/bin/env bash
set -euo pipefail
shift 2
case "$1" in
  whoami) echo "fake-account" ;;
  secrets-store)
    if [[ "$2" == "store" ]]; then echo "48b25ee5db2542d68880929100d0aba7"; else printf "builder-app-key\\nreviewer-app-key\\nfactory-webhook-secret\\n"; fi
    ;;
  dev)
    port=""
    while [[ $# -gt 0 ]]; do
      if [[ "$1" == "--port" ]]; then port="$2"; shift 2; else shift; fi
    done
    exec ${JSON.stringify(process.execPath)} ${JSON.stringify(serverJs)} "$port"
    ;;
esac
`, { mode: 0o755 });
      const r = spawnSync("bash", [new URL("deploy.sh", import.meta.url).pathname, "check"], {
        encoding: "utf8",
        env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir },
      });
      expect(r.status).toBe(1);
      for (const name of missingNames) expect(r.stdout).toContain(`deploy.sh: UNUSABLE ${name}: missing from key-check response`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
