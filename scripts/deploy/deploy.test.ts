// deploy.sh's access-secrets, run with wrangler (npx) stubbed: all three settings go up in one
// `secret bulk`, or none does, checked by the Worker's own check. A version with only some of
// them, or one the Worker refuses, answers 500 on every route.
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { RecoveryStatus } from "../../server/recovery.ts";
import { defaultAnHour, HOUR_MS, STUCK_MS } from "../../core/test/load.ts";
import { readPoint } from "./point.ts";

// A wait a test sees met has room; one it sees run out leaves time for the reads before its end.
const WAIT_S = "250";
const RUNS_OUT_S = "3";

// As the Worker does (server/owner.ts): a POST /factory/sql without a valid Idempotency-Key or a JSON
// content type is answered 400. True when it answered.
function refusedSql(req: IncomingMessage, res: ServerResponse): boolean {
  const key = req.headers["idempotency-key"];
  const error = typeof key !== "string" || !/^[\x21-\x7e]{1,200}$/.test(key) ? "Idempotency-Key: 1 to 200 printable characters"
    : !/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "") ? "content-type: application/json" : null;
  if (error === null) return false;
  res.writeHead(400, { "content-type": "application/json" });
  res.end(JSON.stringify({ error }));
  return true;
}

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

describe("deploy.sh deploy commit wait and scripts/factory fresh-start text (#203)", () => {
  const OLD_COMMIT = "1".repeat(40);
  const NEW_COMMIT = "2".repeat(40);

  async function withFakeFactory(commits: readonly string[], fn: (url: string) => Promise<void> | void, schemaVersion?: number) {
    const { createServer } = await import("node:http");
    let idx = 0;
    const server = createServer((req, res) => {
      if (req.url === "/factory/sql" && req.method === "POST" && refusedSql(req, res)) return;
      if (req.url === "/factory/sql" && req.method === "POST" && schemaVersion !== undefined) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ rows: [{ v: schemaVersion }] }));
        return;
      }
      if (req.url === "/factory") {
        const c = commits[Math.min(idx++, commits.length - 1)]!;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ commit: c }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    try {
      await fn(`http://127.0.0.1:${addr.port}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  async function runAsync(cmd: string, args: string[], env: Record<string, string>) {
    const { spawn } = await import("node:child_process");
    return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(cmd, args, { env });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += String(d); });
      child.stderr.on("data", (d) => { stderr += String(d); });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
  }

  async function runDeploy(url: string, extraEnv: Record<string, string> = {}) {
    const dir = mkdtempSync(join(tmpdir(), "deploy-wait-"));
    try {
      const tokenFile = join(dir, "owner-token");
      writeFileSync(tokenFile, "fake-owner-token\n", { mode: 0o600 });
      const argsFile = join(dir, "wrangler-args.txt");
      writeFileSync(join(dir, "git"), `#!/usr/bin/env bash
case "$1" in
  status) exit 0 ;;
  rev-parse) echo ${NEW_COMMIT} ;;
esac
`, { mode: 0o755 });
      // WRANGLER_EXIT, when set, is the status the stub exits with.
      writeFileSync(join(dir, "npx"), `#!/usr/bin/env bash
printf '%s\n' "$@" > ${JSON.stringify(argsFile)}
echo "Deployed agent-board-2"
echo "  ${url}"
exit "\${WRANGLER_EXIT:-0}"
`, { mode: 0o755 });
      const r = await runAsync("bash", [new URL("deploy.sh", import.meta.url).pathname, "deploy"], {
        PATH: `${dir}:${process.env.PATH}`,
        HOME: dir,
        FACTORY_TOKEN_FILE: tokenFile,
        DEPLOY_WAIT_S: WAIT_S,
        DEPLOY_POLL_S: "0.05",
        ...extraEnv,
      });
      const wranglerArgs = existsSync(argsFile) ? readFileSync(argsFile, "utf8") : "";
      return { ...r, wranglerArgs };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("waits while /factory answers the old commit and succeeds once it answers the deployed commit", async () => {
    await withFakeFactory([OLD_COMMIT, OLD_COMMIT, NEW_COMMIT], async (url) => {
      const r = await runDeploy(url);
      expect(r.status).toBe(0);
      expect(r.wranglerArgs).toContain(`BUILD_COMMIT:${NEW_COMMIT}`);
      expect(r.stdout).toContain(`deploy.sh: object now runs commit ${NEW_COMMIT}`);
    });
  });

  test("stops with a clear message when /factory never switches to the deployed commit", async () => {
    await withFakeFactory([OLD_COMMIT], async (url) => {
      const r = await runDeploy(url, { DEPLOY_WAIT_S: RUNS_OUT_S, DEPLOY_POLL_S: "0.03" });
      expect(r.status).toBe(75);
      expect(r.stderr).toContain(`the object still runs ${OLD_COMMIT}; wait and read again, do not deploy twice`);
    });
  });

  test.each(["1", "75"])("a wrangler that exits %s fails the deploy with a status that is not 75, and does not wait", async (status) => {
    await withFakeFactory([NEW_COMMIT], async (url) => {
      const r = await runDeploy(url, { WRANGLER_EXIT: status });
      expect(r.status).not.toBe(0);
      expect(r.status).not.toBe(75);
      expect(r.stderr).toContain("deploy.sh: wrangler deploy failed");
      expect(r.stdout).not.toContain("waiting up to");
      expect(r.stdout).not.toContain("deploy.sh: deployed commit");
    });
  });

  test("says the schema version was not checked when there is no factory URL and no token file, and deploys", async () => {
    await withFakeFactory([NEW_COMMIT], async (url) => {
      const r = await runDeploy(url, { FACTORY_TOKEN_FILE: join(tmpdir(), "deploy-test-no-such-token") });
      expect(r.status).toBe(0);
      expect(r.stderr).toContain("deploy.sh: schema version not checked: no factory URL or no token file\n");
      expect(r.wranglerArgs).toContain(`BUILD_COMMIT:${NEW_COMMIT}`);
      expect(r.stdout).toContain(`deploy.sh: deployed commit ${NEW_COMMIT}`);
      expect(r.stdout).toContain("deploy.sh: skipping commit wait");
    });
  });

  test("says the schema version was not checked for want of a factory URL when only the URL is missing, and deploys", async () => {
    await withFakeFactory([NEW_COMMIT], async (url) => {
      const r = await runDeploy(url);
      expect(r.status).toBe(0);
      expect(r.stderr).toContain("deploy.sh: schema version not checked: no factory URL\n");
      expect(r.wranglerArgs).toContain(`BUILD_COMMIT:${NEW_COMMIT}`);
      expect(r.stdout).toContain(`deploy.sh: object now runs commit ${NEW_COMMIT}`);
    });
  });

  test("says the schema version was not checked for want of a token file when only the token file is missing, and deploys", async () => {
    await withFakeFactory([NEW_COMMIT], async (url) => {
      const r = await runDeploy(url, { FACTORY_URL: url, FACTORY_TOKEN_FILE: join(tmpdir(), "deploy-test-no-such-token") });
      expect(r.status).toBe(0);
      expect(r.stderr).toContain("deploy.sh: schema version not checked: no token file\n");
      expect(r.wranglerArgs).toContain(`BUILD_COMMIT:${NEW_COMMIT}`);
      expect(r.stdout).toContain("deploy.sh: skipping commit wait");
    });
  });

  test("aborts a hanging /factory request when DEPLOY_WAIT_S expires", async () => {
    const { createServer } = await import("node:http");
    const sockets = new Set<import("node:net").Socket>();
    const server = createServer((_req, _res) => { /* intentionally never responds */ });
    server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const start = Date.now();
      const r = await runDeploy(`http://127.0.0.1:${port}`, { DEPLOY_WAIT_S: "0.2", DEPLOY_POLL_S: "0.05", DEPLOY_CALL_S: String(HOUR_MS / 1000) });
      expect(Date.now() - start).toBeLessThan(STUCK_MS);
      expect(r.status).toBe(75);
      expect(r.stderr).toContain("the object still runs unreachable; wait and read again, do not deploy twice");
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("a /factory read that hangs gives up after DEPLOY_CALL_S and the next read sees the deployed commit", async () => {
    const { createServer } = await import("node:http");
    let asked = 0;
    const server = createServer((req, res) => {
      if (req.url !== "/factory") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      if (asked++ === 0) return; // the first read never gets an answer
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ commit: NEW_COMMIT }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const r = await runDeploy(`http://127.0.0.1:${port}`, { DEPLOY_WAIT_S: WAIT_S, DEPLOY_CALL_S: RUNS_OUT_S, ...defaultAnHour(15_000) });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain(`deploy.sh: object now runs commit ${NEW_COMMIT}`);
      expect(r.stderr).not.toContain("the object still runs");
      expect(asked).toBe(2);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("refuses a checkout older than the database before wrangler, waits 600s by default, and goes on when the version cannot be read", async () => {
    const { LATEST_MIGRATION } = await import("../../server/migrations.ts");
    await withFakeFactory([NEW_COMMIT], async (url) => {
      const r = await runDeploy(url, { FACTORY_URL: url });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`database schema version is ${LATEST_MIGRATION + 1}, newer than this checkout's LATEST_MIGRATION (${LATEST_MIGRATION})`);
      expect(r.stderr).toContain("nothing was deployed");
      expect(r.wranglerArgs).toBe("");
    }, LATEST_MIGRATION + 1);
    await withFakeFactory([NEW_COMMIT], async (url) => {
      const r = await runDeploy(url, { FACTORY_URL: url, DEPLOY_WAIT_S: "" });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain(`waiting up to 600s for the object to run commit ${NEW_COMMIT}`);
      expect(r.wranglerArgs).toContain(`BUILD_COMMIT:${NEW_COMMIT}`);
      expect(r.stderr).not.toContain("schema version not checked");
    }, LATEST_MIGRATION);
    await withFakeFactory([NEW_COMMIT], async (url) => {
      const r = await runDeploy(url, { FACTORY_URL: url });
      expect(r.status).toBe(0);
      expect(r.stdout + r.stderr).toContain("could not read the database's schema version");
      expect(r.wranglerArgs).toContain(`BUILD_COMMIT:${NEW_COMMIT}`);
    });
  });

  test("rejects non-numeric DEPLOY_WAIT_S or DEPLOY_POLL_S before deploying", async () => {
    await withFakeFactory([OLD_COMMIT], async (url) => {
      const r1 = await runDeploy(url, { DEPLOY_WAIT_S: "soon" });
      expect(r1.status).toBe(1);
      expect(r1.wranglerArgs).toBe("");
      expect(r1.stderr).toContain("DEPLOY_WAIT_S must be a non-negative number");
      const r2 = await runDeploy(url, { DEPLOY_POLL_S: "abc" });
      expect(r2.status).toBe(1);
      expect(r2.wranglerArgs).toBe("");
      expect(r2.stderr).toContain("DEPLOY_POLL_S must be a non-negative number");
      const r3 = await runDeploy(url, { DEPLOY_CALL_S: "soon" });
      expect(r3.status).toBe(1);
      expect(r3.wranglerArgs).toBe("");
      expect(r3.stderr).toContain("DEPLOY_CALL_S must be a non-negative number");
    });
  });

  test("scripts/factory fresh-start on 404 warns a recent deploy may not answer yet and names the commit read", async () => {
    await withFakeFactory([OLD_COMMIT], async (url) => {
      const dir = mkdtempSync(join(tmpdir(), "factory-cli-"));
      try {
        const tokenFile = join(dir, "owner-token");
        writeFileSync(tokenFile, "fake-owner-token\n", { mode: 0o600 });
        const r = await runAsync(process.execPath, [new URL("../factory", import.meta.url).pathname, "fresh-start"], {
          PATH: process.env.PATH ?? "", FACTORY_URL: url, FACTORY_TOKEN_FILE: tokenFile,
        });
        expect(r.status).toBe(1);
        expect(r.stderr).toContain("may not answer yet");
        expect(r.stderr).toContain("scripts/factory get factory");
        expect(r.stderr).toContain("commit");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  test("smoke sends its POST /factory/sql with an Idempotency-Key and a JSON content type", async () => {
    const { createServer } = await import("node:http");
    const sql: import("node:http").IncomingHttpHeaders[] = [];
    const server = createServer((req, res) => {
      if (req.url === "/factory/sql" && req.method === "POST") {
        sql.push(req.headers);
        if (refusedSql(req, res)) return;
      }
      const body = req.url === "/healthz" ? { tick_at: 1 } : req.url === "/factory" ? { commit: OLD_COMMIT } : { rows: [] };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const dir = mkdtempSync(join(tmpdir(), "deploy-smoke-"));
    try {
      mkdirSync(join(dir, ".factory"));
      writeFileSync(join(dir, ".factory", "owner-token"), "fake-owner-token\n", { mode: 0o600 });
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const r = await runAsync("bash", [new URL("deploy.sh", import.meta.url).pathname, "smoke", url], { PATH: process.env.PATH ?? "", HOME: dir });
      expect(r.status).toBe(0);
      expect(sql).toHaveLength(1);
      expect(sql[0]!.authorization).toBe("Bearer fake-owner-token");
      expect(sql[0]!["idempotency-key"]).toMatch(/^smoke-[0-9]+$/);
      expect(sql[0]!["content-type"]).toBe("application/json");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("deploy.sh rollout (#339)", () => {
  const OLD_COMMIT = "1".repeat(40);
  const NEW_COMMIT = "2".repeat(40);
  const SECRET_TOKEN = "super-secret-owner-token-do-not-print";
  const SCHEMA_SQL = readFileSync(new URL("../../server/schema.sql", import.meta.url), "utf8");
  const LOCAL_CONFIG_HASH = createHash("sha256").update(readFileSync(new URL("../../factory.deploy.json", import.meta.url))).digest("hex");
  const DIFFERENT_CONFIG_HASH = "f".repeat(64);

  interface FakeJob { id: number; ticket_id: number; kind: string; state: "queued" | "leased" | "succeeded" | "parked"; runner_id?: number | null; config_hash?: string }
  interface FakeTicket { id: number; phase: string; title: string; archived?: number; spec_hash?: string }
  interface FakeRunner { id: number; name: string; enabled: boolean; limited: boolean; last_seen_at: number | null; version: string | null; can?: string[] }
  interface FakeFault { id: number; class: string; subject: string; resolved_seq: number | null }

  interface FakeState {
    commit: string;
    config_hash: string;
    halted: boolean;
    halt_reason: string | null;
    halt_seq: number | null;
    halt_note: string | null;
    main_red: boolean; // main was read red, and not green since (core/halt.ts)
    // The seqs of the owner's Halts that changed nothing, over a halt in force: only the log has them (T419).
    pressed: number[];
    // The factory reads main's checks, as core/halt.ts Read and Go: red halts a factory not halted, because main is
    // red; green ends that halt, and no other.
    readMain: (ci: "pass" | "fail") => void;
    // A Halt pressed, as POST /factory/halt is, without its request: as core/step.ts and core/halt.ts Press.
    press: (note: string | null) => void;
    tick_at: number;
    jobs: FakeJob[];
    tickets: FakeTicket[];
    runners: FakeRunner[];
    faults: FakeFault[];
    migration: number;
    hang?: "halt" | "resume"; // that POST is never answered
    hangTaken?: boolean; // ... though it is carried out
    onDeploy?: (state: FakeState) => void;
    onHalt?: (state: FakeState) => void;
    onResume?: (state: FakeState) => void; // after a resume was taken, before it is answered
    onSqlLeasedPoll?: (poll: number, state: FakeState) => void;
    failLeased?: (poll: number) => boolean; // true: that query for leased jobs is answered HTTP 503
    onFactoryPoll?: (poll: number, state: FakeState) => void;
    failFactory?: (poll: number) => boolean; // true: that GET /factory is answered HTTP 503
    onSudo?: (args: string, state: FakeState) => void | Promise<void>; // the fake sudo ran with these arguments; it is answered when this ends
    // The JSON of a 200 from GET /factory, GET /faults or a query (what: "GET /factory", "GET /faults" or its SQL), replaced.
    answer?: (what: string, body: unknown, state: FakeState) => unknown;
    recovery: ((state: FakeState) => unknown) | null; // the JSON of a 200 from GET /factory/recovery (statusOf); null, a Worker older than it: its 404
  }

  // GET /factory/recovery of the fake factory as it stands: halted, the point of its log's end.
  function statusOf(s: FakeState): RecoveryStatus {
    const last = s.halt_seq ?? 10;
    return {
      commit: s.commit === "" ? null : s.commit, code_migration: s.migration, migration: s.migration, too_new: false, halted: s.halted, now: Date.now(), last_seq: last,
      after: { seq: last, ts: 1_700_000_000_000, next_ts: null, events: 0, tickets: [] }, runners: [],
      refusals: s.halted ? [] : ["the factory is not halted: halt it first (POST /factory/halt)"],
      point: s.halted ? { seq: last, bookmark: "bookmark-1", proof: "c".repeat(64) } : null, confirm: `go back to seq ${last}`,
    };
  }

  async function latestMigration(): Promise<number> {
    const { LATEST_MIGRATION } = await import("../../server/migrations.ts");
    return LATEST_MIGRATION;
  }

  async function withRolloutFactory(
    init: Partial<FakeState>,
    fn: (url: string, state: FakeState, log: { halts: string[]; resumes: number; resumeBodies: unknown[]; deploys: number; sudo: string[]; order: string[]; pid: number; refreshes: number[] }) => Promise<void>,
  ) {
    const { createServer } = await import("node:http");
    const now = Date.now();
    const state: FakeState = {
      commit: OLD_COMMIT,
      config_hash: LOCAL_CONFIG_HASH,
      halted: false,
      halt_reason: null,
      halt_seq: null,
      halt_note: null,
      main_red: false,
      pressed: [],
      readMain: () => {},
      press: () => {},
      tick_at: now,
      jobs: [],
      tickets: [],
      runners: [{ id: 1, name: "leo-mac", enabled: true, limited: false, last_seen_at: now, version: OLD_COMMIT }],
      faults: [],
      migration: await latestMigration(),
      recovery: statusOf,
      ...init,
    };
    const events = new Map<number, { payload: string }>();
    let seq = 10;
    if (state.halted && state.halt_seq !== null) {
      events.set(state.halt_seq, { payload: JSON.stringify({ reason: state.halt_reason, note: state.halt_note }) });
      seq = Math.max(seq, state.halt_seq);
    }
    state.readMain = (ci) => {
      state.main_red = ci === "fail";
      if (ci === "fail" && !state.halted) {
        seq++;
        Object.assign(state, { halted: true, halt_reason: "baseline", halt_seq: seq, halt_note: null });
        events.set(seq, { payload: JSON.stringify({ reason: "baseline" }) });
      } else if (ci === "pass" && state.halted && state.halt_reason === "baseline") {
        seq++;
        Object.assign(state, { halted: false, halt_reason: null, halt_seq: null, halt_note: null, tick_at: Date.now() });
      }
    };
    // As core/step.ts: a factory halted because main is red becomes the owner's, from this event (core/halt.ts Press);
    // any other halt stays as it is, and only the log has this Halt.
    state.press = (note) => {
      seq++;
      if (!state.halted || state.halt_reason === "baseline") {
        Object.assign(state, { halted: true, halt_reason: "owner", halt_seq: seq, halt_note: note });
        events.set(seq, { payload: JSON.stringify({ reason: "owner", note }) });
      } else {
        state.pressed.push(seq);
      }
    };
    const seenKeys = new Map<string, string>();
    // order: the halts and the fake sudo's calls, in the order they came; "ask sudo ..." when sudo asked for the password.
    // pid: the process that ran sudo -v (deploy.sh). refreshes: when each sudo -n -v began, in ms (0 or NaN: not known).
    const log = { halts: [] as string[], resumes: 0, resumeBodies: [] as unknown[], deploys: 0, sudo: [] as string[], order: [] as string[], pid: 0, refreshes: [] as number[] };
    let leasedPolls = 0;
    let factoryPolls = 0;

    const readBody = (req: import("node:http").IncomingMessage) =>
      new Promise<string>((resolve) => {
        let data = "";
        req.on("data", (c) => { data += String(c); });
        req.on("end", () => resolve(data));
      });

    const server = createServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${SECRET_TOKEN}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not signed in" }));
        return;
      }
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && state.hang !== undefined && u.pathname === `/factory/${state.hang}` && !state.hangTaken) return;
      if (req.method === "GET" && u.pathname === "/factory") {
        factoryPolls++;
        state.onFactoryPoll?.(factoryPolls, state);
        if (state.failFactory?.(factoryPolls)) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unavailable" }));
          return;
        }
        const body = {
          factory: {
            id: 1,
            halted: state.halted,
            halt_reason: state.halt_reason,
            halt_seq: state.halt_seq,
            main_red: state.main_red,
            config_hash: state.config_hash,
            tick_at: state.tick_at,
          },
          repo: "YangLeoZhao/agent-board-2",
          commit: state.commit,
          runners: state.runners,
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(state.answer ? state.answer("GET /factory", body, state) : body));
        return;
      }
      if (req.method === "GET" && u.pathname === "/faults") {
        const openOnly = u.searchParams.get("open") === "1";
        const faults = openOnly ? state.faults.filter((f) => f.resolved_seq === null) : state.faults;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(state.answer ? state.answer("GET /faults", { faults }, state) : { faults }));
        return;
      }
      if (req.method === "GET" && u.pathname === "/factory/recovery") {
        // A Worker older than recovery points answers as server/owner.ts does a read it does not know.
        res.writeHead(state.recovery === null ? 404 : 200, { "content-type": "application/json" });
        res.end(JSON.stringify(state.recovery === null ? { error: "no such read" } : state.recovery(state)));
        return;
      }
      if (req.method === "POST" && u.pathname === "/factory/halt") {
        const key = String(req.headers["idempotency-key"] ?? "");
        if (key && seenKeys.has(key)) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(seenKeys.get(key)!);
          return;
        }
        const body = JSON.parse(await readBody(req) || "{}") as { note?: string | null };
        const note = body.note ?? null;
        log.halts.push(note ?? "");
        log.order.push("halt");
        // Halted already, the server answers that it was.
        const already = state.halted;
        state.press(note);
        state.onHalt?.(state);
        if (state.hang === "halt") return;
        const out = JSON.stringify(already ? { seq, already: "the factory was already halted: it stays halted until you resume it" } : { seq });
        if (key) seenKeys.set(key, out);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(out);
        return;
      }
      if (req.method === "POST" && u.pathname === "/factory/resume") {
        const key = String(req.headers["idempotency-key"] ?? "");
        if (key && seenKeys.has(key)) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(seenKeys.get(key)!);
          return;
        }
        const body = JSON.parse(await readBody(req) || "{}") as { unless_red?: boolean; if_halt?: number };
        log.resumes++;
        log.resumeBodies.push(body);
        // As server/owner.ts: a rollout's resume of the halt `if_halt` made, refused before any event unless that halt is
        // the owner's in force and the owner has pressed no Halt since (core/halt.ts RolloutEnds).
        const ifHalt = body.if_halt;
        if (ifHalt !== undefined && !(state.halted && state.halt_reason === "owner" && state.halt_seq === ifHalt && !state.pressed.some((p) => p > ifHalt))) {
          if (state.hang === "resume") return;
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ why: "halted-since" }));
          return;
        }
        seq++;
        // As core/step.ts: a resume with no halt to end is refused. Unless main is red, only the owner's halt, and over a
        // red main it becomes a halt because main is red, from this event (core/halt.ts ResumeUnlessRed).
        const unlessRed = body.unless_red === true;
        let status = 200;
        let out: string;
        if (!state.halted || (unlessRed && state.halt_reason !== "owner")) {
          status = 409;
          out = JSON.stringify({ seq, rejected: "not-enabled", why: null });
        } else if (unlessRed && state.main_red) {
          Object.assign(state, { halt_reason: "baseline", halt_seq: seq, halt_note: null });
          out = JSON.stringify({ seq, halted: "main is red: the factory stays halted, and resumes by itself once main is green" });
        } else {
          state.halted = false;
          state.halt_reason = null;
          state.halt_seq = null;
          state.halt_note = null;
          state.tick_at = Date.now();
          out = JSON.stringify({ seq });
        }
        if (status === 200) state.onResume?.(state);
        if (state.hang === "resume") return;
        if (key) seenKeys.set(key, out);
        res.writeHead(status, { "content-type": "application/json" });
        res.end(out);
        return;
      }
      if (req.method === "POST" && u.pathname === "/factory/sql") {
        if (refusedSql(req, res)) return;
        const body = JSON.parse(await readBody(req) || "{}") as { sql: string; params?: (string | number | null)[] };
        if (body.sql.includes("state = 'leased'")) {
          leasedPolls++;
          state.onSqlLeasedPoll?.(leasedPolls, state);
          if (state.failLeased?.(leasedPolls)) {
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "unavailable" }));
            return;
          }
        }
        const { DatabaseSync } = await import("node:sqlite");
        const db = new DatabaseSync(":memory:");
        try {
          db.exec(SCHEMA_SQL);
          db.exec("PRAGMA foreign_keys = OFF"); // a ticket in build or review is seeded before its job
          for (const r of state.runners) {
            db.prepare("INSERT INTO runners (id, name, token_hash, enabled, last_seen_at, limited, version) VALUES (?, ?, 'tok', ?, ?, ?, ?)")
              .run(r.id, r.name, r.enabled ? 1 : 0, r.last_seen_at, r.limited ? 1 : 0, r.version);
          }
          const seededTickets = new Set<number>();
          const insertTicket = (t: FakeTicket) => {
            seededTickets.add(t.id);
            const workPhase = ["build", "ci", "review", "owner", "queued", "merge", "merging"].includes(t.phase);
            const jobPhase = t.phase === "build" || t.phase === "review";
            const slotPhase = t.phase === "merge" || t.phase === "merging";
            const matchingJob = state.jobs.find((j) => j.ticket_id === t.id)?.id ?? (jobPhase ? 9000 + t.id : null);
            db.prepare(
              `INSERT INTO tickets (
                id, title, body, spec_hash, created_seq, archived, phase, phase_seq,
                park_reason, job_id, slot, slot_seq, queued_seq, approved, approved_hash, merge_rec
              ) VALUES (?, ?, '', ?, 1, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ).run(
              t.id,
              t.title,
              t.spec_hash ?? "spec",
              t.archived ?? 0,
              t.phase,
              t.phase === "parked" ? "budget-work" : null,
              jobPhase ? matchingJob : null,
              slotPhase ? 1 : 0,
              slotPhase ? 1 : null,
              t.phase === "queued" ? 1 : null,
              workPhase ? 1 : 0,
              workPhase ? (t.spec_hash ?? "spec") : null,
              t.phase === "merged" ? "{}" : null,
            );
          };
          for (const t of state.tickets) insertTicket(t);
          for (const j of state.jobs) {
            if (!seededTickets.has(j.ticket_id)) {
              insertTicket({ id: j.ticket_id, phase: "idle", title: `T${j.ticket_id}` });
            }
            const leased = j.state === "leased";
            const runnerId = leased ? (j.runner_id ?? state.runners[0]?.id ?? 1) : null;
            db.prepare(
              `INSERT INTO jobs (
                id, ticket_id, kind, approval_no, cause, inputs, state, park_reason,
                gen, max_gen, token, runner_id, outcome, created_seq
              ) VALUES (?, ?, ?, 1, 'approve', ?, ?, ?, 0, 3, ?, ?, ?, 1)`,
            ).run(
              j.id,
              j.ticket_id,
              j.kind,
              JSON.stringify({ config_hash: j.config_hash ?? state.config_hash }),
              j.state,
              j.state === "parked" ? "cancelled" : null,
              leased ? 1 : null,
              runnerId,
              j.state === "succeeded" ? "pushed" : null,
            );
          }
          for (const [evSeq, ev] of events) {
            db.prepare("INSERT INTO events (seq, ts, kind, actor, payload, config_hash) VALUES (?, ?, 'Halted', 'owner', ?, ?)")
              .run(evSeq, Date.now(), ev.payload, state.config_hash);
          }
          db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(state.migration, Date.now());
          const rows = db.prepare(body.sql).all(...(body.params ?? []));
          const answer = { rows, truncated: false };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(state.answer ? state.answer(body.sql, answer, state) : answer));
        } catch (err) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: String(err) }));
        } finally {
          db.close();
        }
        return;
      }
      if (req.method === "POST" && u.pathname === "/_test/sudo") {
        const args = await readBody(req);
        log.order.push(`${req.headers["x-asked"] === "1" ? "ask " : ""}sudo ${args}`);
        if (args === "-v") log.pid = Number(req.headers["x-ppid"]);
        if (args === "-n -v") log.refreshes.push(Number(req.headers["x-start"]) * 1000);
        if (args === "-v" || args === "-n -v") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end("{}");
          return;
        }
        log.sudo.push(args);
        await state.onSudo?.(args, state);
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      if (req.method === "POST" && u.pathname === "/_test/deploy") {
        log.deploys++;
        state.onDeploy?.(state);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      await fn(`http://127.0.0.1:${port}`, state, log);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  async function runRollout(
    url: string,
    opts: {
      args?: string[];
      extraEnv?: Record<string, string>;
      gitDirty?: boolean;
      head?: string;
      originMain?: string;
      isAncestor?: boolean;
      tty?: boolean; // run under a pseudo-terminal (util-linux script): step 7 installs itself
      devinPlist?: boolean; // the Devin adapter's LaunchDaemons plist exists
      sudoFails?: string; // the fake sudo fails when its arguments are exactly this
      launchd?: string[]; // files in the LaunchDaemons directory step 7 reads named runners from
      sudoKeeps?: boolean; // false: the fake sudo keeps no password (timestamp_timeout=0), so it asks every time
      sudoLoses?: boolean; // the fake sudo loses its password after each successful -n -v
      sudoHangs?: number; // the fake sudo's n-th -n -v hangs: it becomes an hour's sleep
      slowPs?: boolean; // pgrep and pkill wait 0.5 s after their work: a stop in two steps leaves time between them
      interrupt?: Promise<void>; // stdin is a pipe, and Ctrl-C is typed into it when this resolves
    } = {},
  ) {
    const { spawn } = await import("node:child_process");
    const dir = mkdtempSync(join(tmpdir(), "deploy-rollout-"));
    try {
      const tokenFile = join(dir, "owner-token");
      writeFileSync(tokenFile, `${SECRET_TOKEN}\n`, { mode: 0o600 });
      const head = opts.head ?? NEW_COMMIT;
      const originMain = opts.originMain ?? NEW_COMMIT;
      const isAncestor = opts.isAncestor ?? true;
      writeFileSync(join(dir, "git"), `#!/usr/bin/env bash
case "$1" in
  status) ${opts.gitDirty ? 'echo " M README.md"' : 'true'} ;;
  fetch) exit 0 ;;
  rev-parse)
    if [[ "\${2-}" == "HEAD" ]]; then echo "${head}"
    elif [[ "\${2-}" == "origin/main" ]]; then echo "${originMain}"
    elif [[ "\${2-}" == "--verify" ]]; then echo "${head}"
    else echo "${head}"; fi ;;
  merge-base) exit ${isAncestor ? 0 : 1} ;;
  *) exit 0 ;;
esac
`, { mode: 0o755 });
      writeFileSync(join(dir, "npx"), `#!/usr/bin/env bash
curl -fsS -X POST -H "authorization: Bearer ${SECRET_TOKEN}" "${url}/_test/deploy" >/dev/null
echo "Deployed agent-board-2"
echo "  ${url}"
exit "\${WRANGLER_EXIT:-0}"
`, { mode: 0o755 });
      // The fake sudo keeps its password in the file stamp: without it a plain call asks (and makes it), and -n fails.
      const stamp = join(dir, "stamp");
      const checks = join(dir, "checks");
      writeFileSync(join(dir, "sudo"), `#!/usr/bin/env bash
start=\${EPOCHREALTIME-}
asked=0
if [[ $1 != -n && ! -e "${stamp}" ]]; then asked=1; ${opts.sudoKeeps === false ? ":" : `touch "${stamp}"`}; fi
curl -fsS -X POST -H "authorization: Bearer ${SECRET_TOKEN}" -H "x-asked: $asked" -H "x-ppid: $PPID" -H "x-start: $start" --data-raw "$*" "${url}/_test/sudo" >/dev/null
${opts.sudoHangs ? `if [[ "$*" == "-n -v" ]]; then echo >>"${checks}"; [[ $(wc -l <"${checks}") -ne ${opts.sudoHangs} ]] || exec /bin/sleep 3600; fi` : ""}
[[ $1 != -n || -e "${stamp}" ]] || exit 1
${opts.sudoLoses ? `[[ "$*" != "-n -v" ]] || rm -f "${stamp}"` : ""}
[[ "$*" != "${opts.sudoFails ?? ""}" ]]
`, { mode: 0o755 });
      // Each sleep writes down its caller and itself: among them, the loop that keeps sudo's password fresh.
      const loopFile = join(dir, "loop");
      const leftFile = join(dir, "left");
      writeFileSync(join(dir, "sleep"), `#!/usr/bin/env bash
echo "$PPID $$" >>"${loopFile}"
exec /bin/sleep "$@"
`, { mode: 0o755 });
      if (opts.slowPs) {
        for (const ps of ["pgrep", "pkill"]) {
          writeFileSync(join(dir, ps), `#!/usr/bin/env bash
s=0; PATH='${process.env.PATH}' ${ps} "$@" || s=$?; /bin/sleep 0.5; exit $s
`, { mode: 0o755 });
        }
      }
      const devinPlist = join(dir, "com.agentboard2.devin.plist");
      if (opts.devinPlist) writeFileSync(devinPlist, "");
      const launchdDir = join(dir, "LaunchDaemons");
      mkdirSync(launchdDir);
      for (const f of opts.launchd ?? []) writeFileSync(join(launchdDir, f), "");
      const argv = [new URL("deploy.sh", import.meta.url).pathname, "rollout", "--by", "tester", ...(opts.args ?? [])];
      // Inside the terminal, after deploy.sh: which of the loop's processes still run (not zombies), looked
      // at up to 30 times 0.1 s apart. Outside it would be too late: the terminal's close ends the loop.
      const look = `if [ -f '${loopFile}' ]; then i=0; while :; do left=""; for p in $(cat '${loopFile}'); do st=$(ps -o stat= -p "$p" | tr -d ' '); case "$st" in ""|Z*) ;; *) left="$left $p" ;; esac; done; i=$((i + 1)); if [ -z "$left" ] || [ $i -ge 30 ]; then break; fi; /bin/sleep 0.1; done; printf %s "\${left# }" >'${leftFile}'; fi`;
      const [cmd, cmdArgs] = opts.tty
        ? ["script", ["-qefc", `trap : INT; ${["bash", ...argv].map((a) => `'${a}'`).join(" ")}; s=$?; ${look}; exit $s`, "/dev/null"]]
        : ["bash", argv];
      return await new Promise<{ status: number | null; stdout: string; stderr: string; devinPlist: string; loop: string | null }>((resolve, reject) => {
        const child = spawn(cmd, cmdArgs, {
          stdio: [opts.interrupt ? "pipe" : "ignore", "pipe", "pipe"],
          env: {
            PATH: `${dir}:${process.env.PATH}`,
            HOME: dir,
            FACTORY_URL: url,
            FACTORY_TOKEN_FILE: tokenFile,
            DEPLOY_WAIT_S: WAIT_S,
            DEPLOY_POLL_S: "0.03",
            ROLLOUT_DRAIN_WAIT_S: WAIT_S,
            ROLLOUT_RUNNER_WAIT_S: WAIT_S,
            ROLLOUT_POLL_S: "0.03",
            ROLLOUT_DEVIN_PLIST: devinPlist,
            ROLLOUT_LAUNCHD_DIR: launchdDir,
            ...opts.extraEnv,
          },
        });
        let stdout = "";
        let stderr = "";
        child.stdout!.on("data", (d) => { stdout += String(d); });
        child.stderr!.on("data", (d) => { stderr += String(d); });
        child.on("error", reject);
        void opts.interrupt?.then(() => { child.stdin?.write("\x03"); });
        child.on("close", (status) => {
          child.stdin?.destroy();
          resolve({ status, stdout, stderr, devinPlist, loop: existsSync(leftFile) ? readFileSync(leftFile, "utf8") : null });
        });
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("refuses on a config change with a queued job and changes nothing", async () => {
    await withRolloutFactory({
      config_hash: DIFFERENT_CONFIG_HASH,
      jobs: [{ id: 41, ticket_id: 101, kind: "review", state: "queued" }],
    }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("config_hash changed");
      expect(r.stderr).toContain("J41");
      expect(r.stderr).toContain("Two ways out");
      expect(log.halts).toEqual([]);
      expect(log.deploys).toBe(0);
      expect(state.halted).toBe(false);
      expect(r.stdout + r.stderr).not.toContain(SECRET_TOKEN);
    });
  });

  test("refuses on a config change with a leased job and changes nothing", async () => {
    await withRolloutFactory({
      config_hash: DIFFERENT_CONFIG_HASH,
      jobs: [{ id: 42, ticket_id: 102, kind: "build", state: "leased" }],
    }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("config_hash changed");
      expect(r.stderr).toContain("J42");
      expect(log.halts).toEqual([]);
      expect(log.deploys).toBe(0);
      expect(state.halted).toBe(false);
      expect(r.stdout + r.stderr).not.toContain(SECRET_TOKEN);
    });
  });

  test("refuses on a config change with a ticket in ci and changes nothing", async () => {
    await withRolloutFactory({
      config_hash: DIFFERENT_CONFIG_HASH,
      tickets: [{ id: 103, phase: "ci", title: "wait for checks" }],
    }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("config_hash changed");
      expect(r.stderr).toContain("T103 (ci)");
      expect(r.stderr).toContain("Two ways out");
      expect(log.halts).toEqual([]);
      expect(log.deploys).toBe(0);
      expect(state.halted).toBe(false);
      expect(r.stdout + r.stderr).not.toContain(SECRET_TOKEN);
    });
  });

  test("proceeds on an unchanged config with a queued job and prints no token", async () => {
    await withRolloutFactory({
      config_hash: LOCAL_CONFIG_HASH,
      jobs: [{ id: 50, ticket_id: 110, kind: "build", state: "queued" }],
      onDeploy: (s) => { s.commit = NEW_COMMIT; },
      onFactoryPoll: (_n, s) => {
        if (s.commit === NEW_COMMIT) {
          s.runners[0]!.version = NEW_COMMIT;
          s.runners[0]!.last_seen_at = Date.now();
        }
      },
    }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(0);
      expect(log.halts).toEqual([`rollout ${NEW_COMMIT.slice(0, 7)} by tester`]);
      expect(log.deploys).toBe(1);
      expect(log.resumes).toBe(1);
      expect(state.halted).toBe(false);
      expect(r.stdout).toContain("rollout complete");
      expect(r.stdout + r.stderr).not.toContain(SECRET_TOKEN);
    });
  });

  test("waits for a leased job to finish and then deploys, waits for runner, verifies and resumes", async () => {
    await withRolloutFactory({
      config_hash: LOCAL_CONFIG_HASH,
      jobs: [{ id: 60, ticket_id: 120, kind: "build", state: "leased" }],
      onSqlLeasedPoll: (poll, s) => { if (poll >= 3) s.jobs = []; },
      onDeploy: (s) => { s.commit = NEW_COMMIT; },
      onFactoryPoll: (poll, s) => {
        if (s.commit === NEW_COMMIT && poll >= 6) {
          s.runners[0]!.version = NEW_COMMIT;
          s.runners[0]!.last_seen_at = Date.now();
        }
      },
    }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("waiting for leased job(s): J60 (T120, build)");
      expect(r.stdout).toContain("sudo scripts/runner-service/install.sh");
      expect(log.deploys).toBe(1);
      expect(log.resumes).toBe(1);
      expect(state.halted).toBe(false);
      expect(r.stdout + r.stderr).not.toContain(SECRET_TOKEN);
    });
  });

  test("stops and leaves the factory halted when the deployed commit does not appear", async () => {
    await withRolloutFactory({
      config_hash: LOCAL_CONFIG_HASH,
      onDeploy: () => { /* commit stays OLD_COMMIT */ },
    }, async (url, state, log) => {
      const r = await runRollout(url, { extraEnv: { DEPLOY_WAIT_S: RUNS_OUT_S } });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("step 6/9");
      expect(r.stderr).toContain(NEW_COMMIT);
      expect(r.stderr).toContain("scripts/deploy/deploy.sh rollout --by tester");
      expect(r.stderr).toContain("the factory remains halted");
      expect(state.halted).toBe(true);
      expect(log.resumes).toBe(0);
      expect(r.stdout + r.stderr).not.toContain(SECRET_TOKEN);
    });
  });

  test("stops at step 6 with the factory halted when the upload fails, without the wait-and-run-again advice", async () => {
    await withRolloutFactory({ config_hash: LOCAL_CONFIG_HASH }, async (url, state, log) => {
      const r = await runRollout(url, { extraEnv: { WRANGLER_EXIT: "1" } });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("rollout stopped at step 6/9: the Worker deploy failed; the factory remains halted");
      expect(r.stderr).not.toContain("Wait until");
      expect(r.stdout + r.stderr).not.toContain("scripts/deploy/deploy.sh rollout");
      expect(log.deploys).toBe(1);
      expect(state.halted).toBe(true);
      expect(log.resumes).toBe(0);
      expect(r.stdout + r.stderr).not.toContain(SECRET_TOKEN);
    });
  });

  test("stops and leaves the factory halted when a runner stays on the old version", async () => {
    await withRolloutFactory({
      config_hash: LOCAL_CONFIG_HASH,
      onDeploy: (s) => { s.commit = NEW_COMMIT; },
    }, async (url, state, log) => {
      const r = await runRollout(url, { extraEnv: { ROLLOUT_RUNNER_WAIT_S: RUNS_OUT_S } });
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("sudo scripts/runner-service/install.sh");
      expect(r.stderr).toContain("step 7/9");
      expect(r.stderr).toContain("the factory remains halted");
      expect(state.halted).toBe(true);
      expect(log.resumes).toBe(0);
      expect(r.stdout + r.stderr).not.toContain(SECRET_TOKEN);
    });
  });

  // Keys that take no job (#406) never report a commit: no step of the rollout may wait for one or judge it.
  // Each test names what fails if the filter is dropped at one of the four places that read the runner list.
  describe("with a doctor and a checker key registered", () => {
    const mac = (version: string): FakeRunner => ({ id: 1, name: "leo-mac", enabled: true, limited: false, last_seen_at: Date.now(), version, can: ["build:factory", "review"] });
    const keys: FakeRunner[] = [["doctor", "propose"], ["instinct", "check"]].map(([name, can], i) =>
      ({ id: i + 2, name: name!, enabled: true, limited: false, last_seen_at: null, version: null, can: [can!] }));

    test("a rollout whose runner is behind waits for that runner only, verifies and resumes (the wait, the verify)", async () => {
      let after = 0;
      await withRolloutFactory({
        runners: [mac(OLD_COMMIT), ...keys],
        onDeploy: (s) => { s.commit = NEW_COMMIT; },
        // Behind when step 7 looks, on the commit a few polls later.
        onFactoryPoll: (_n, s) => { if (s.commit === NEW_COMMIT && ++after >= 4) s.runners[0] = mac(NEW_COMMIT); },
      }, async (url, state, log) => {
        const r = await runRollout(url);
        expect(r.stderr).toBe("");
        expect(r.status).toBe(0);
        expect(r.stdout).toContain(`runners behind (leo-mac(${OLD_COMMIT}));`);
        expect(r.stdout).toContain(`runners: leo-mac@${NEW_COMMIT.slice(0, 7)}, elapsed`);
        expect(log.resumes).toBe(1);
        expect(state.halted).toBe(false);
      });
    });

    test("a rollout whose runner already reports the commit installs nothing (step 7's first look)", async () => {
      await withRolloutFactory({
        runners: [mac(OLD_COMMIT), ...keys],
        onDeploy: (s) => { s.commit = NEW_COMMIT; s.runners[0] = mac(NEW_COMMIT); },
      }, async (url, _state, log) => {
        const r = await runRollout(url);
        expect(r.status).toBe(0);
        expect(r.stdout).toContain("step 7/9: all enabled runners already report");
        expect(log.resumes).toBe(1);
      });
    });

    test("a rollout run again after it completed only verifies: no halt, no resume (the preflight)", async () => {
      await withRolloutFactory({ commit: NEW_COMMIT, runners: [mac(NEW_COMMIT), ...keys] }, async (url, _state, log) => {
        const r = await runRollout(url);
        expect(r.status).toBe(0);
        expect(log).toMatchObject({ halts: [], deploys: 0, resumes: 0 });
      });
    });

    test.each([["review"], ["build:devin"]])("a runner holding only %s is still waited for", async (can) => {
      await withRolloutFactory({
        runners: [mac(OLD_COMMIT), { ...mac(OLD_COMMIT), id: 2, name: "behind", can: [can] }],
        onDeploy: (s) => { s.commit = NEW_COMMIT; s.runners[0] = mac(NEW_COMMIT); },
      }, async (url, state) => {
        const r = await runRollout(url, { extraEnv: { ROLLOUT_RUNNER_WAIT_S: RUNS_OUT_S } });
        expect(r.status).toBe(1);
        expect(r.stderr).toContain(`timed out waiting for runners (behind(${OLD_COMMIT}))`);
        expect(state.halted).toBe(true);
      });
    });
  });

  const MAIN = "scripts/runner-service/install.sh";
  const DEVIN = "scripts/runner-service/install.sh --devin";
  // Two enabled runners on one Mac: each catches up only when its own service is reinstalled.
  const twoServices = (): Partial<FakeState> => ({
    runners: [
      { id: 1, name: "leo-mac", enabled: true, limited: false, last_seen_at: Date.now(), version: OLD_COMMIT },
      { id: 2, name: "devin", enabled: true, limited: false, last_seen_at: Date.now(), version: OLD_COMMIT },
    ],
    onDeploy: (s) => { s.commit = NEW_COMMIT; },
    onSudo: (args, s) => {
      const r = s.runners[args === DEVIN ? 1 : 0]!;
      r.version = NEW_COMMIT;
      r.last_seen_at = Date.now();
    },
  });

  // The pseudo-terminal comes from util-linux `script -qefc`, which macOS `script` does not accept.
  const ttyTest = test.skipIf(process.platform !== "linux");

  ttyTest("step 7 at a terminal with the Devin adapter's plist: installs the runner, then the adapter, and completes (#356)", async () => {
    await withRolloutFactory(twoServices(), async (url, state, log) => {
      const r = await runRollout(url, { tty: true, devinPlist: true });
      expect(r.status).toBe(0);
      expect(log.sudo).toEqual([MAIN, DEVIN]);
      expect(r.stdout).toContain("rollout complete");
      expect(log.resumes).toBe(1);
      expect(state.halted).toBe(false);
    });
  });

  ttyTest("step 7 at a terminal without the Devin adapter's plist: installs only the runner (#356)", async () => {
    await withRolloutFactory({ ...twoServices(), runners: twoServices().runners!.slice(0, 1) }, async (url, state, log) => {
      const r = await runRollout(url, { tty: true });
      expect(r.status).toBe(0);
      expect(log.sudo).toEqual([MAIN]);
      expect(r.stdout).not.toContain("--devin");
      expect(r.stdout).toContain("rollout complete");
      expect(log.resumes).toBe(1);
      expect(state.halted).toBe(false);
    });
  });

  ttyTest("step 7: a failed Devin adapter install stops the rollout with the factory halted, naming the command (#356)", async () => {
    await withRolloutFactory(twoServices(), async (url, state, log) => {
      const r = await runRollout(url, { tty: true, devinPlist: true, sudoFails: DEVIN });
      expect(r.status).toBe(1);
      expect(log.sudo).toEqual([MAIN, DEVIN]);
      const rerun = "`scripts/deploy/deploy.sh rollout --by tester`";
      expect(r.stdout.replace(/\r\n/g, "\n")).toContain(`rollout stopped at step 7/9: sudo ${DEVIN} failed (it ran because ${r.devinPlist} exists).
To recover, first choice: fix the Devin adapter, then run ${rerun} again.
Last resort: uninstall the adapter (sudo scripts/runner-service/uninstall.sh --devin), disable its runner (scripts/factory runner-disable <id>; \`scripts/factory get factory\` lists the runners with their ids), then run ${rerun} again.
Disabling cannot be undone: to bring the adapter back, register it under a new name with a new credential (scripts/factory runner-add); the factory remains halted`);
      expect(state.halted).toBe(true);
      expect(log.resumes).toBe(0);
    });
  });

  ttyTest("step 7: a failed runner install stops the rollout with the factory halted, before the Devin adapter (#356)", async () => {
    await withRolloutFactory(twoServices(), async (url, state, log) => {
      const r = await runRollout(url, { tty: true, devinPlist: true, sudoFails: MAIN });
      expect(r.status).toBe(1);
      expect(log.sudo).toEqual([MAIN]);
      expect(r.stdout).toContain(`rollout stopped at step 7/9: sudo ${MAIN} failed; the factory remains halted`);
      expect(state.halted).toBe(true);
      expect(log.resumes).toBe(0);
    });
  });

  test("step 7 by hand names the Devin adapter's default plist path (#356)", async () => {
    await withRolloutFactory(twoServices(), async (url) => {
      const r = await runRollout(url, { extraEnv: { ROLLOUT_DEVIN_PLIST: "", ROLLOUT_RUNNER_WAIT_S: RUNS_OUT_S } });
      expect(r.stdout).toContain("only on a host where the Devin adapter is installed (/Library/LaunchDaemons/com.agentboard2.devin.plist exists):");
    });
  });

  // Named runners beside leo-mac and the Devin adapter: each catches up when its own service is reinstalled.
  const NAMED = (n: string) => `${MAIN} --name ${n}`;
  const PLIST = (n: string) => `com.agentboard2.runner-${n}.plist`;
  const withNamed = (...names: string[]): Partial<FakeState> => ({
    ...twoServices(),
    runners: ["leo-mac", "devin", ...names].map((name, i) => ({ id: i + 1, name, enabled: true, limited: false, last_seen_at: Date.now(), version: OLD_COMMIT })),
    onSudo: (args, s) => {
      const r = s.runners.find((x) => x.name === (args === MAIN ? "leo-mac" : args === DEVIN ? "devin" : args.slice(NAMED("").length)))!;
      r.version = NEW_COMMIT;
      r.last_seen_at = Date.now();
    },
  });
  const step7 = (out: string) => out.split(/\r?\n/).filter((l) => l.includes("step 7/9"));

  ttyTest("step 7 with no named runner: today's commands and output, unchanged (#370)", async () => {
    await withRolloutFactory(twoServices(), async (url, state, log) => {
      const r = await runRollout(url, { tty: true, devinPlist: true });
      expect(r.status).toBe(0);
      expect(log.sudo).toEqual([MAIN, DEVIN]);
      expect(step7(r.stdout)).toEqual([
        `deploy.sh: rollout step 7/9: running sudo ${MAIN} (behind: leo-mac(${OLD_COMMIT}), devin(${OLD_COMMIT}))`,
        `deploy.sh: rollout step 7/9: running sudo ${DEVIN} (the Devin adapter's service is installed)`,
        `deploy.sh: rollout step 7/9: all enabled runners report ${NEW_COMMIT}`,
      ]);
      expect(state.halted).toBe(false);
    });
  });

  ttyTest("step 7 with one named runner's plist: installs the runner, then the named one, and completes (#370)", async () => {
    await withRolloutFactory({ ...withNamed("jessie"), runners: withNamed("jessie").runners!.filter((x) => x.name !== "devin") }, async (url, state, log) => {
      const r = await runRollout(url, { tty: true, launchd: [PLIST("jessie")] });
      expect(r.status).toBe(0);
      expect(log.sudo).toEqual([MAIN, NAMED("jessie")]);
      expect(r.stdout).toContain(`running sudo ${NAMED("jessie")} (the runner jessie's service is installed)`);
      expect(r.stdout).toContain("rollout complete");
      expect(log.resumes).toBe(1);
      expect(state.halted).toBe(false);
    });
  });

  ttyTest("step 7 with two named runners: the runner, the Devin adapter, then both by name in order (#370)", async () => {
    await withRolloutFactory(withNamed("beta", "alpha"), async (url, state, log) => {
      const r = await runRollout(url, { tty: true, devinPlist: true, launchd: [PLIST("beta"), PLIST("alpha")] });
      expect(r.status).toBe(0);
      expect(log.sudo).toEqual([MAIN, DEVIN, NAMED("alpha"), NAMED("beta")]);
      expect(r.stdout).toContain("rollout complete");
      expect(state.halted).toBe(false);
    });
  });

  ttyTest("step 7: a named runner's failed install stops the rollout halted, naming it and the way back (#370)", async () => {
    await withRolloutFactory(withNamed("alpha", "beta"), async (url, state, log) => {
      const r = await runRollout(url, { tty: true, launchd: [PLIST("alpha"), PLIST("beta")], sudoFails: NAMED("alpha") });
      expect(r.status).toBe(1);
      expect(log.sudo).toEqual([MAIN, NAMED("alpha")]);
      const rerun = "`scripts/deploy/deploy.sh rollout --by tester`";
      expect(r.stdout.replace(/\r\n/g, "\n")).toContain(`rollout stopped at step 7/9: sudo ${NAMED("alpha")} failed (it ran because /`);
      expect(r.stdout.replace(/\r\n/g, "\n")).toContain(`/LaunchDaemons/${PLIST("alpha")} exists).
To recover, first choice: fix the runner alpha, then run ${rerun} again.
Last resort: uninstall the runner alpha (sudo scripts/runner-service/uninstall.sh --name alpha), disable its runner (scripts/factory runner-disable <id>; \`scripts/factory get factory\` lists the runners with their ids), then run ${rerun} again.
Disabling cannot be undone: to bring the runner alpha back, register it under a new name with a new credential (scripts/factory runner-add); the factory remains halted`);
      expect(state.halted).toBe(true);
      expect(log.resumes).toBe(0);
    });
  });

  ttyTest("step 7 ignores a file in LaunchDaemons that is not a named runner's plist (#370)", async () => {
    await withRolloutFactory({ ...withNamed("jessie"), runners: withNamed("jessie").runners!.filter((x) => x.name !== "devin") }, async (url, state, log) => {
      const r = await runRollout(url, {
        tty: true,
        launchd: ["com.agentboard2.runner.plist", "com.agentboard2.devin.plist", PLIST("Bad_Name"), PLIST("9lives"), `${PLIST("jessie")}.bak`, "com.agentboard2.runner-.plist", PLIST("jessie")],
      });
      expect(r.status).toBe(0);
      expect(log.sudo).toEqual([MAIN, NAMED("jessie")]);
      expect(state.halted).toBe(false);
    });
  });

  test("step 7 by hand names the named runners' command and their default plist path (#370)", async () => {
    await withRolloutFactory(twoServices(), async (url, _state, log) => {
      const r = await runRollout(url, { extraEnv: { ROLLOUT_LAUNCHD_DIR: "", ROLLOUT_RUNNER_WAIT_S: RUNS_OUT_S }, launchd: [PLIST("jessie")] });
      expect(log.sudo).toEqual([]);
      expect(r.stdout).toContain(`and, for each runner installed by name N on a host (/Library/LaunchDaemons/com.agentboard2.runner-N.plist exists):\n  sudo ${MAIN} --name N\n`);
    });
  });

  ttyTest("step 7 by hand prints the runner's command and the Devin adapter's, and runs neither (#356)", async () => {
    let switched = 0; // the first poll that sees the new commit (step 6's last); step 7 reads the next
    await withRolloutFactory({
      ...twoServices(),
      onFactoryPoll: (n, s) => {
        if (s.commit !== NEW_COMMIT) return;
        switched ||= n;
        if (n >= switched + 3) for (const r of s.runners) { r.version = NEW_COMMIT; r.last_seen_at = Date.now(); }
      },
    }, async (url, state, log) => {
      const r = await runRollout(url, { tty: true, devinPlist: true, args: ["--install-by-hand"] });
      expect(r.status).toBe(0);
      expect(log.sudo).toEqual([]);
      expect(log.order).toEqual(["halt"]);
      expect(r.stdout).toContain(`run this command on each runner host:\r\n  sudo ${MAIN}\r\n`);
      expect(r.stdout).toContain("only on a host where the Devin adapter is installed");
      expect(r.stdout).toContain(`  sudo ${DEVIN}\r\n`);
      expect(state.halted).toBe(false);
    });
  });

  // T221: step 7's sudo password is asked before the halt, and kept fresh until step 7 is done.
  const SUDO_ASK = ["ask sudo -v", "sudo -n -v"];
  const NO_KEEP = "sudo keeps no password on this machine";
  const oneService = (): Partial<FakeState> => ({ ...twoServices(), runners: twoServices().runners!.slice(0, 1) });

  ttyTest("password: asked before the halt, and kept fresh so that step 7 asks nothing", async () => {
    let order: string[] = [];
    await withRolloutFactory({
      ...twoServices(),
      jobs: [{ id: 70, ticket_id: 130, kind: "build", state: "leased" }],
      onSqlLeasedPoll: (_poll, s) => { if (order.filter((o) => o === "sudo -n -v").length >= 4) s.jobs = []; },
    }, async (url, state, log) => {
      order = log.order;
      const r = await runRollout(url, { tty: true, devinPlist: true, extraEnv: { ROLLOUT_SUDO_EVERY_S: "1" } });
      expect(r.status).toBe(0);
      expect(log.order.slice(0, 2)).toEqual(SUDO_ASK);
      expect(log.order.indexOf("halt")).toBeGreaterThan(1);
      expect(log.order.slice(1).filter((o) => o.startsWith("ask "))).toEqual([]);
      expect(log.sudo).toEqual([MAIN, DEVIN]);
      expect(state.halted).toBe(false);
    });
  });

  ttyTest("password: a sudo that keeps none says so once, keeps nothing fresh, and step 7 asks as before", async () => {
    await withRolloutFactory(twoServices(), async (url, state, log) => {
      const r = await runRollout(url, { tty: true, devinPlist: true, sudoKeeps: false });
      expect(r.status).toBe(0);
      expect(r.stdout.split(NO_KEEP).length - 1).toBe(1);
      expect(r.loop).toBeNull();
      expect(log.order).toEqual([...SUDO_ASK, "halt", `ask sudo ${MAIN}`, `ask sudo ${DEVIN}`]);
      expect(state.halted).toBe(false);
    });
  });

  ttyTest("password: refused, the rollout ends before the halt and changes nothing", async () => {
    await withRolloutFactory(twoServices(), async (url, state, log) => {
      const r = await runRollout(url, { tty: true, devinPlist: true, sudoFails: "-v" });
      expect(r.status).toBe(1);
      expect(r.stdout + r.stderr).toContain("this run changed nothing");
      expect(log.halts).toEqual([]);
      expect(log.order).toEqual(["ask sudo -v"]);
      expect(log.deploys).toBe(0);
      expect(state.halted).toBe(false);
    });
  });

  ttyTest("password: a run after a failed install asks at its start, though halted already; one with nothing behind asks nothing", async () => {
    await withRolloutFactory(twoServices(), async (url, state, log) => {
      const first = await runRollout(url, { tty: true, devinPlist: true, sudoFails: MAIN });
      expect(first.status).toBe(1);
      expect(state.halted).toBe(true);
      log.order.length = 0;
      const second = await runRollout(url, { tty: true, devinPlist: true });
      expect(second.status).toBe(0);
      expect(log.order).toEqual([...SUDO_ASK, `sudo ${MAIN}`, `sudo ${DEVIN}`]);
      expect(state.halted).toBe(false);
      log.order.length = 0;
      const third = await runRollout(url, { tty: true, devinPlist: true });
      expect(third.status).toBe(0);
      expect(log.order).toEqual([]);
    });
  });

  ttyTest("password: a Worker that reports no commit is still halted before its deploy", async () => {
    await withRolloutFactory({ ...oneService(), commit: "" }, async (url, _state, log) => {
      await runRollout(url, { tty: true });
      expect(log.order.slice(0, 3)).toEqual([...SUDO_ASK, "halt"]);
      expect(log.deploys).toBe(1);
    });
  });

  ttyTest.each<[string, Partial<FakeState>, Parameters<typeof runRollout>[1], number]>([
    ["success", {}, {}, 0],
    ["a halt that is not answered", { hang: "halt" }, { extraEnv: { ROLLOUT_CALL_TIMEOUT_S: RUNS_OUT_S } }, 1],
    ["a job that does not drain", { jobs: [{ id: 71, ticket_id: 131, kind: "build", state: "leased" }] }, { extraEnv: { ROLLOUT_DRAIN_WAIT_S: RUNS_OUT_S } }, 1],
    ["a failed deploy", {}, { extraEnv: { WRANGLER_EXIT: "1" } }, 1],
    ["a failed install", {}, { sudoFails: MAIN }, 1],
    ["a runner that stays behind", { onSudo: () => {} }, { extraEnv: { ROLLOUT_RUNNER_WAIT_S: RUNS_OUT_S } }, 1],
    ["a failed verification", { faults: [{ id: 8, class: "config-mismatch", subject: "R1", resolved_seq: null }] }, {}, 1],
  ])("password: the loop that keeps it fresh is gone after %s", async (_name, init, opts, status) => {
    await withRolloutFactory({ ...oneService(), ...init }, async (url, _state, log) => {
      const r = await runRollout(url, { tty: true, ...opts });
      expect(r.status).toBe(status);
      expect(log.order.slice(0, 2)).toEqual(SUDO_ASK);
      expect(r.loop).toBe("");
    });
  });

  ttyTest("password: Ctrl-C while waiting for leased jobs ends the loop that keeps it fresh", async () => {
    let typed!: () => void;
    const interrupt = new Promise<void>((resolve) => { typed = resolve; });
    await withRolloutFactory({
      ...oneService(),
      jobs: [{ id: 72, ticket_id: 132, kind: "build", state: "leased" }],
      onSqlLeasedPoll: (poll) => { if (poll === 3) typed(); },
    }, async (url, state, log) => {
      const r = await runRollout(url, { tty: true, interrupt });
      expect(r.status).not.toBe(0);
      expect(r.stdout + r.stderr).not.toContain("timed out waiting for leased");
      expect(log.order.slice(0, 2)).toEqual(SUDO_ASK);
      expect(r.loop).toBe("");
      expect(state.halted).toBe(true);
    });
  });

  // T231: a lost password is said once, the loop survives no SIGKILL, and step 5 survives a failed query.
  const LOST = "deploy.sh: rollout: sudo no longer keeps the password: step 7 will ask";

  // T242: sudo forgets after 5 minutes by default, so a refresh comes at least every 240 s.
  // 18446744073709551617 is 2^64 + 1: a test of bash arithmetic alone would read it as 1.
  test.each([["0"], ["0.5"], ["x"], ["241"], ["1".repeat(23)], ["18446744073709551617"]])("password: ROLLOUT_SUDO_EVERY_S=%s is refused before anything", async (every) => {
    await withRolloutFactory(oneService(), async (url, state, log) => {
      const r = await runRollout(url, { extraEnv: { ROLLOUT_SUDO_EVERY_S: every } });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`rollout: ROLLOUT_SUDO_EVERY_S must be whole seconds, 1 to 240 (got '${every}')`);
      expect(log.order).toEqual([]);
      expect(state.halted).toBe(false);
    });
  });

  test("password: ROLLOUT_SUDO_EVERY_S=240 is allowed: the rollout completes", async () => {
    await withRolloutFactory({
      onDeploy: (s) => {
        s.commit = NEW_COMMIT;
        s.runners[0]!.version = NEW_COMMIT;
        s.runners[0]!.last_seen_at = Date.now();
      },
    }, async (url, state, log) => {
      const r = await runRollout(url, { extraEnv: { ROLLOUT_SUDO_EVERY_S: "240" } });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("rollout complete");
      expect(log.resumes).toBe(1);
      expect(state.halted).toBe(false);
    });
  });

  ttyTest("password: lost while jobs drain, it is said once before step 6, and step 7 asks", async () => {
    await withRolloutFactory({
      ...oneService(),
      jobs: [{ id: 73, ticket_id: 133, kind: "build", state: "leased" }],
      onHalt: (s) => { setTimeout(() => { s.jobs = []; }, 3500); },
    }, async (url, state, log) => {
      const r = await runRollout(url, { tty: true, sudoLoses: true, extraEnv: { ROLLOUT_SUDO_EVERY_S: "1" } });
      expect(r.status).toBe(0);
      expect(r.stdout.split(LOST).length - 1).toBe(1);
      expect(r.stdout.indexOf(LOST)).toBeLessThan(r.stdout.indexOf("rollout step 6/9"));
      expect(log.order).toEqual([...SUDO_ASK, "halt", "sudo -n -v", `ask sudo ${MAIN}`]);
      expect(state.halted).toBe(false);
    });
  });

  ttyTest("password: a SIGKILL to the rollout while jobs drain ends the loop that keeps it fresh", async () => {
    let killRollout = () => {};
    await withRolloutFactory({
      ...oneService(),
      jobs: [{ id: 74, ticket_id: 134, kind: "build", state: "leased" }],
      onSqlLeasedPoll: (poll) => { if (poll === 3) killRollout(); },
    }, async (url, state, log) => {
      killRollout = () => { process.kill(log.pid, "SIGKILL"); };
      const r = await runRollout(url, { tty: true, extraEnv: { ROLLOUT_SUDO_EVERY_S: "1" } });
      expect(log.pid).toBeGreaterThan(0);
      expect(r.status).toBe(137);
      expect(r.loop).toBe("");
      expect(state.halted).toBe(true);
    });
  });

  ttyTest("password: the loop that keeps it fresh stops after step 7's install, saying nothing", async () => {
    await withRolloutFactory({ ...oneService() }, async (url, state, log) => {
      // The install is answered just after a refresh, so the next is due a second later; step 7's wait,
      // after stop_sudo, begins with the first GET /factory after that. A loop that goes on refreshes about four times in it.
      let answered = false;
      let waiting = 0;
      state.onSudo = async (args) => {
        if (args !== MAIN) return;
        const seen = log.refreshes.length;
        while (log.refreshes.length === seen) await new Promise((resolve) => setTimeout(resolve, 10));
        answered = true;
      };
      state.onFactoryPoll = () => { if (answered && waiting === 0) waiting = Date.now(); };
      const r = await runRollout(url, { tty: true, extraEnv: { ROLLOUT_SUDO_EVERY_S: "1", ROLLOUT_RUNNER_WAIT_S: "4" } });
      expect(r.status).toBe(1);
      expect(log.order).toContain(`sudo ${MAIN}`);
      expect(waiting).toBeGreaterThan(0);
      for (const at of log.refreshes) expect(at).toBeGreaterThan(0);
      // A refresh that began before stop_sudo may be written down after the install; none may begin in the wait.
      expect(log.refreshes.filter((at) => at > waiting)).toEqual([]);
      expect(r.stdout).not.toContain("no longer keeps");
      expect(state.halted).toBe(true);
    });
  });

  test.each<[number, boolean]>([[1, true], [4, true], [5, false]])("password: step 5 after %i failed queries for leased jobs in a row deploys: %s", async (failures, deploys) => {
    await withRolloutFactory({
      failLeased: (poll) => poll <= failures,
      onDeploy: (s) => {
        s.commit = NEW_COMMIT;
        s.runners[0]!.version = NEW_COMMIT;
        s.runners[0]!.last_seen_at = Date.now();
      },
    }, async (url, state, log) => {
      const r = await runRollout(url);
      const retries = r.stderr.split("failed to query leased jobs (HTTP 503)").length - 1;
      expect(log.halts).toHaveLength(1);
      if (deploys) {
        expect(r.status).toBe(0);
        expect(retries).toBe(failures);
        expect(log.deploys).toBe(1);
        expect(state.halted).toBe(false);
      } else {
        expect(r.status).toBe(1);
        expect(retries).toBe(failures);
        expect(r.stderr).toContain("rollout stopped at step 5/9: failed to query leased jobs (HTTP 503); the factory remains halted");
        expect(log.deploys).toBe(0);
        expect(state.halted).toBe(true);
      }
    });
  });

  // T242: each failure run is counted on its own; the drain wait keeps its deadline; the two single reads are retried.
  const deployed = (s: FakeState) => {
    s.commit = NEW_COMMIT;
    s.runners[0]!.version = NEW_COMMIT;
    s.runners[0]!.last_seen_at = Date.now();
  };

  test("step 5: two runs of 4 failed queries, split by one that answers, still deploy", async () => {
    await withRolloutFactory({
      jobs: [{ id: 75, ticket_id: 135, kind: "build", state: "leased" }],
      failLeased: (poll) => poll < 10 && poll !== 5,
      onSqlLeasedPoll: (poll, s) => { if (poll >= 10) s.jobs = []; },
      onDeploy: deployed,
    }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(0);
      expect(r.stderr.split("failed to query leased jobs (HTTP 503)").length - 1).toBe(8);
      expect(r.stderr.split("rollout step 5/9: failed to query leased jobs (HTTP 503)").length - 1).toBe(8);
      expect(r.stdout).toContain("waiting for leased job(s): J75 (T135, build)");
      expect(r.stdout).toContain("rollout step 5/9: no leased jobs");
      expect(log.deploys).toBe(1);
      expect(state.halted).toBe(false);
    });
  });

  test("step 5: queries that all fail stop at the drain wait's deadline, not 5 polls later", async () => {
    const times: number[] = [];
    await withRolloutFactory({
      failLeased: () => { times.push(Date.now()); return true; },
    }, async (url, state, log) => {
      const r = await runRollout(url, { extraEnv: { ROLLOUT_DRAIN_WAIT_S: "1", ROLLOUT_POLL_S: "5" } });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/rollout stopped at step 5\/9: failed to query leased jobs \(HTTP 503\); the factory remains halted/);
      expect(log.deploys).toBe(0);
      expect(state.halted).toBe(true);
      expect(times.length).toBeGreaterThanOrEqual(2);
      expect(times.length).toBeLessThanOrEqual(3);
      const span = times[times.length - 1]! - times[0]!;
      expect(span).toBeGreaterThanOrEqual(700);
      expect(span).toBeLessThanOrEqual(2500);
    });
  });

  // Reads of GET /factory: 1 preflight, 2 the check after step 5, 3 its read again before the deploy, 4 the deploy's wait,
  // 5 step 7's runner versions.
  test.each<[number, number, boolean]>([[2, 4, true], [2, 5, false], [5, 4, true], [5, 5, false]])(
    "GET /factory answering 503 from its read %i on, %i times in a row: deploys: %s",
    async (from, failures, completes) => {
      await withRolloutFactory({
        failFactory: (poll) => poll >= from && poll < from + failures,
        onDeploy: deployed,
      }, async (url, state, log) => {
        const r = await runRollout(url);
        const step = from === 2 ? 5 : 7;
        const what = from === 2 ? "read GET /factory" : "read runner versions from GET /factory";
        expect(r.stderr.split(`rollout step ${step}/9: failed to ${what} (HTTP 503), `).length - 1).toBe(Math.min(failures, 4));
        expect(log.halts).toHaveLength(1);
        if (completes) {
          expect(r.status).toBe(0);
          expect(r.stdout).toContain("rollout complete");
          expect(log.deploys).toBe(1);
          expect(state.halted).toBe(false);
        } else {
          expect(r.status).toBe(1);
          expect(r.stderr).toContain(step === 5
            ? "rollout stopped at step 5/9: failed to read GET /factory (HTTP 503); the factory remains halted"
            : "rollout stopped at step 7/9: failed to read runner versions from GET /factory; the factory remains halted");
          expect(log.deploys).toBe(step === 5 ? 0 : 1);
          expect(state.halted).toBe(true);
        }
      });
    },
  );

  test.each<[number, boolean]>([[4, true], [5, false]])("the check after step 5: its query failing %i times in a row deploys: %s", async (failures, completes) => {
    let failed = 0;
    await withRolloutFactory({
      // An answer without its rows is a failed read.
      answer: (what, body) => (what.includes("FROM events WHERE seq") && failed++ < failures ? {} : body),
      onDeploy: deployed,
    }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.stderr.split("rollout step 5/9: failed to query POST /factory/sql (the answer has no list of rows), ").length - 1).toBe(Math.min(failures, 4));
      if (completes) {
        expect(r.status).toBe(0);
        expect(log.deploys).toBe(1);
        expect(state.halted).toBe(false);
      } else {
        expect(r.status).toBe(1);
        expect(r.stderr).toContain("rollout stopped at step 5/9: failed to query POST /factory/sql (the answer has no list of rows); the factory remains halted");
        expect(log.deploys).toBe(0);
        expect(state.halted).toBe(true);
      }
    });
  });

  // T249: while the check after step 5 retries its query, the halt changes: it reads the halt again before the deploy.
  test.each<[string, (s: FakeState) => void, string]>([
    ["resumed by hand", (s) => { s.halted = false; },
      "rollout stopped at step 5/9: factory is not halted by this rollout (halted=false, reason=owner); the factory is not halted"],
    ["replaced by another halt", (s) => { s.halt_seq = (s.halt_seq ?? 0) + 1; },
      "rollout stopped at step 5/9: the halt was replaced by another; the factory remains halted"],
  ])("the check after step 5: the halt %s while its query is retried: stops, nothing deployed", async (_name, change, says) => {
    let changed = false;
    await withRolloutFactory({
      answer: (what, body, s) => {
        if (changed || !what.includes("FROM events WHERE seq")) return body;
        changed = true;
        change(s);
        return {};
      },
      onDeploy: deployed,
    }, async (url, _state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(1);
      expect(r.stderr.split("; retrying").length - 1).toBe(1);
      expect(r.stderr).toContain(says);
      expect(log.halts).toHaveLength(1);
      expect(log.deploys).toBe(0);
      expect(log.resumes).toBe(0);
    });
  });

  // A failed read of GET /factory waits ROLLOUT_POLL_S before the next: read 2 is the check after step 5, read 5 step 7's first look.
  test.each([[2], [5]])("GET /factory read %i failing once: the next read comes a poll later", async (failing) => {
    const times: number[] = [];
    await withRolloutFactory({
      onFactoryPoll: () => { times.push(Date.now()); },
      failFactory: (poll) => poll === failing,
      onDeploy: deployed,
    }, async (url, state, log) => {
      const r = await runRollout(url, { extraEnv: { ROLLOUT_POLL_S: "0.3" } });
      expect(r.status).toBe(0);
      expect(r.stderr.split("; retrying").length - 1).toBe(1);
      expect(times[failing]! - times[failing - 1]!).toBeGreaterThanOrEqual(250);
      expect(log.deploys).toBe(1);
      expect(state.halted).toBe(false);
    });
  });

  ttyTest("password: a refresh that hangs when step 7 is done is stopped before it can fail, saying nothing", async () => {
    let order: string[] = [];
    await withRolloutFactory({
      ...oneService(),
      jobs: [{ id: 76, ticket_id: 136, kind: "build", state: "leased" }],
      onSqlLeasedPoll: (_poll, s) => { if (order.filter((o) => o === "sudo -n -v").length >= 2) s.jobs = []; },
    }, async (url, state, log) => {
      order = log.order;
      const r = await runRollout(url, { tty: true, sudoHangs: 2, slowPs: true, extraEnv: { ROLLOUT_SUDO_EVERY_S: "1" } });
      expect(r.status).toBe(0);
      expect(log.order).toEqual([...SUDO_ASK, "halt", "sudo -n -v", `sudo ${MAIN}`]);
      expect(r.stdout).not.toContain("no longer keeps");
      expect(state.halted).toBe(false);
    });
  });

  test("stops and leaves the factory halted when a config-mismatch fault is open", async () => {
    await withRolloutFactory({
      config_hash: LOCAL_CONFIG_HASH,
      faults: [{ id: 7, class: "config-mismatch", subject: "R1", resolved_seq: null }],
      onDeploy: (s) => {
        s.commit = NEW_COMMIT;
        s.runners[0]!.version = NEW_COMMIT;
        s.runners[0]!.last_seen_at = Date.now();
      },
    }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("step 8/9");
      expect(r.stderr).toContain("config-mismatch");
      expect(r.stderr).toContain("the factory remains halted");
      expect(state.halted).toBe(true);
      expect(log.resumes).toBe(0);
      expect(r.stdout + r.stderr).not.toContain(SECRET_TOKEN);
    });
  });

  test("an older Lima image fault advises a rebuild after rollout without blocking resume", async () => {
    await withRolloutFactory({
      config_hash: LOCAL_CONFIG_HASH,
      faults: [{ id: 7, class: "config-mismatch", subject: "image:R1", resolved_seq: null }],
      onDeploy: (s) => {
        s.commit = NEW_COMMIT;
        s.runners[0]!.version = NEW_COMMIT;
        s.runners[0]!.last_seen_at = Date.now();
      },
    }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(0);
      expect(r.stderr).toMatch(/runner leo-mac \(R1\).*after the rollout, run runner\/lima\/build-image/);
      expect(state.halted).toBe(false);
      expect(log.resumes).toBe(1);
    });
  });

  describe("the recovery point (T315)", () => {
    // A directory for the points of this test; removed after it.
    function pointsDir(): string {
      const d = mkdtempSync(join(tmpdir(), "deploy-points-"));
      dirs.push(d);
      return join(d, "recovery");
    }
    const dirs: string[] = [];
    afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
    const files = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir) : []);
    const newRunner = (s: FakeState) => {
      if (s.commit === NEW_COMMIT) {
        s.runners[0]!.version = NEW_COMMIT;
        s.runners[0]!.last_seen_at = Date.now();
      }
    };

    test("is saved with the factory halted, before the deploy, and says so", async () => {
      const dir = pointsDir();
      const atDeploy: { files: string[]; halted: boolean }[] = [];
      await withRolloutFactory({
        onDeploy: (s) => { atDeploy.push({ files: files(dir), halted: s.halted }); s.commit = NEW_COMMIT; },
        onFactoryPoll: (_n, s) => newRunner(s),
      }, async (url, state, log) => {
        const r = await runRollout(url, { extraEnv: { FACTORY_RECOVERY_DIR: dir } });
        expect(r.stderr).not.toContain("recovery point");
        expect(r.status).toBe(0);
        expect(log.deploys).toBe(1);
        expect(atDeploy).toEqual([{ files: [expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ-1111111\.json$/)], halted: true }]);
        const file = join(dir, atDeploy[0]!.files[0]!);
        // The halt is the fake's event 11, the log's end.
        expect(r.stdout).toContain(`recovery point saved: ${file} (commit 1111111, migration ${state.migration}, seq 11)\n`);
        expect(readPoint(file)).toMatchObject({ commit: OLD_COMMIT, seq: 11, to: NEW_COMMIT }); // all it holds: point.test.ts
        expect(readFileSync(file, "utf8")).not.toContain(SECRET_TOKEN);
        expect(r.stdout.indexOf("recovery point saved")).toBeLessThan(r.stdout.indexOf("deploying Worker commit"));
        expect(state.halted).toBe(false);
      });
    });

    test("one that cannot be saved stops the rollout before the deploy, the factory halted; with --without-recovery-point it goes on", async () => {
      const dir = pointsDir();
      await withRolloutFactory({
        recovery: (s) => ({ ...statusOf(s), point: null }),
        onDeploy: (s) => { s.commit = NEW_COMMIT; },
        onFactoryPoll: (_n, s) => newRunner(s),
      }, async (url, state, log) => {
        const first = await runRollout(url, { extraEnv: { FACTORY_RECOVERY_DIR: dir } });
        expect(first.status).toBe(1);
        expect(first.stderr).toContain("recovery point not saved: the server gave no point");
        expect(first.stderr).toContain("rollout stopped at step 6/9: the recovery point could not be saved, and nothing was deployed");
        expect(first.stderr).toContain("Run `scripts/deploy/deploy.sh rollout --by tester` again");
        expect(first.stderr).toContain("`scripts/deploy/deploy.sh rollout --by tester --without-recovery-point`");
        expect(first.stderr).toContain("the factory remains halted");
        expect(first.stdout).not.toContain("deploying Worker");
        expect(log.deploys).toBe(0);
        expect(state.halted).toBe(true);
        expect(log.resumes).toBe(0);
        expect(files(dir)).toEqual([]);

        const second = await runRollout(url, { args: ["--without-recovery-point"], extraEnv: { FACTORY_RECOVERY_DIR: dir } });
        expect(second.stderr).toBe("");
        expect(second.status).toBe(0);
        expect(second.stdout).toContain("already halted");
        expect(second.stdout).toContain("no recovery point saved (--without-recovery-point): this rollout cannot be undone with rollback\n");
        expect(log.halts).toHaveLength(1);
        expect(log.deploys).toBe(1);
        expect(log.resumes).toBe(1);
        expect(files(dir)).toEqual([]);
      });
    });

    test("a Worker older than recovery points answers 404: there is no point, and the rollout goes on", async () => {
      const dir = pointsDir();
      await withRolloutFactory({
        recovery: null,
        onDeploy: (s) => { s.commit = NEW_COMMIT; },
        onFactoryPoll: (_n, s) => newRunner(s),
      }, async (url, state, log) => {
        const r = await runRollout(url, { extraEnv: { FACTORY_RECOVERY_DIR: dir } });
        expect(r.stderr).toBe("");
        expect(r.status).toBe(0);
        expect(r.stdout).toContain("no recovery point: the Worker that runs answers 404 to GET /factory/recovery: it is older than recovery points");
        expect(log.deploys).toBe(1);
        expect(state.halted).toBe(false);
        expect(files(dir)).toEqual([]);
      });
    });

    test("a point with an empty bookmark is none: the rollout stops before the deploy, the factory halted", async () => {
      const dir = pointsDir();
      await withRolloutFactory({
        recovery: (s) => {
          const status = statusOf(s);
          return { ...status, point: { ...status.point!, bookmark: "" } };
        },
        onDeploy: (s) => { s.commit = NEW_COMMIT; },
      }, async (url, state, log) => {
        const r = await runRollout(url, { extraEnv: { FACTORY_RECOVERY_DIR: dir } });
        expect(r.status).toBe(1);
        expect(r.stderr).toContain("recovery point not saved: what the server gave is no point: no bookmark");
        expect(r.stderr).toContain("rollout stopped at step 6/9");
        expect(r.stdout).not.toContain("recovery point saved");
        expect(log.deploys).toBe(0);
        expect(state.halted).toBe(true);
        expect(files(dir)).toEqual([]);
      });
    });

    ttyTest("a rollout with --without-recovery-point that stops at step 7 names the option in the command to run again", async () => {
      const dir = pointsDir();
      await withRolloutFactory(twoServices(), async (url, state, log) => {
        const r = await runRollout(url, { args: ["--without-recovery-point"], tty: true, devinPlist: true, sudoFails: DEVIN, extraEnv: { FACTORY_RECOVERY_DIR: dir } });
        expect(r.status).toBe(1);
        const out = r.stdout.replace(/\r\n/g, "\n");
        expect(out).toContain("no recovery point saved (--without-recovery-point)");
        expect(out).toContain("rollout stopped at step 7/9");
        expect(out).toContain("then run `scripts/deploy/deploy.sh rollout --by tester --without-recovery-point` again");
        expect(log.deploys).toBe(1);
        expect(state.halted).toBe(true);
        expect(files(dir)).toEqual([]);
      });
    });

    test("a run again after the Worker was deployed saves none: the moment has passed", async () => {
      const dir = pointsDir();
      await withRolloutFactory({ onDeploy: (s) => { s.commit = NEW_COMMIT; } }, async (url, state, log) => {
        const first = await runRollout(url, { extraEnv: { FACTORY_RECOVERY_DIR: dir, ROLLOUT_RUNNER_WAIT_S: RUNS_OUT_S } });
        expect(first.status).toBe(1);
        expect(first.stderr).toContain("step 7/9");
        expect(log.deploys).toBe(1);
        const saved = files(dir);
        expect(saved).toHaveLength(1);

        newRunner(state);
        const second = await runRollout(url, { extraEnv: { FACTORY_RECOVERY_DIR: dir } });
        expect(second.status).toBe(0);
        expect(second.stdout).toContain("already runs commit");
        expect(second.stdout).not.toContain("recovery point");
        expect(log.deploys).toBe(1);
        expect(files(dir)).toEqual(saved);
      });
    });
  });

  test("a second run continues from where the first stopped (skips halt and deploy)", async () => {
    await withRolloutFactory({
      config_hash: LOCAL_CONFIG_HASH,
      onDeploy: (s) => { s.commit = NEW_COMMIT; },
    }, async (url, state, log) => {
      // First run stops at step 7 because runner stays on OLD_COMMIT.
      const first = await runRollout(url, { extraEnv: { ROLLOUT_RUNNER_WAIT_S: RUNS_OUT_S } });
      expect(first.status).toBe(1);
      expect(state.halted).toBe(true);
      expect(log.halts).toHaveLength(1);
      expect(log.deploys).toBe(1);
      expect(log.resumes).toBe(0);

      // Operator installs runner, then re-runs rollout to continue.
      state.runners[0]!.version = NEW_COMMIT;
      state.runners[0]!.last_seen_at = Date.now();
      const second = await runRollout(url);
      expect(second.status).toBe(0);
      expect(second.stdout).toContain("already halted");
      expect(second.stdout).toContain("already runs commit");
      expect(log.halts).toHaveLength(1);
      expect(log.deploys).toBe(1);
      expect(log.resumes).toBe(1);
      expect(state.halted).toBe(false);
      expect(second.stdout + second.stderr).not.toContain(SECRET_TOKEN);
    });
  });

  test("does not take over or resume a factory halted by someone else", async () => {
    await withRolloutFactory({
      config_hash: LOCAL_CONFIG_HASH,
      halted: true,
      halt_reason: "owner",
      halt_seq: 99,
      halt_note: "investigating incident",
    }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("already halted by someone else");
      expect(log.halts).toEqual([]);
      expect(log.deploys).toBe(0);
      expect(log.resumes).toBe(0);
      expect(state.halted).toBe(true);
      expect(r.stdout + r.stderr).not.toContain(SECRET_TOKEN);
    });
  });

  test("refuses dirty checkout, non-main HEAD without --commit, and stops on migration mismatch", async () => {
    await withRolloutFactory({ config_hash: LOCAL_CONFIG_HASH }, async (url, state, log) => {
      const dirty = await runRollout(url, { gitDirty: true });
      expect(dirty.status).toBe(1);
      expect(dirty.stderr).toContain("uncommitted changes");

      const behind = await runRollout(url, { head: OLD_COMMIT, originMain: NEW_COMMIT });
      expect(behind.status).toBe(1);
      expect(behind.stderr).toContain("does not equal origin/main");

      const notAnc = await runRollout(url, { args: ["--commit", OLD_COMMIT], head: OLD_COMMIT, originMain: NEW_COMMIT, isAncestor: false });
      expect(notAnc.status).toBe(1);
      expect(notAnc.stderr).toContain("not an ancestor of origin/main");

      expect(log.halts).toEqual([]);
      expect(state.halted).toBe(false);
    });

    await withRolloutFactory({
      config_hash: LOCAL_CONFIG_HASH,
      migration: 0,
      onDeploy: (s) => {
        s.commit = NEW_COMMIT;
        s.runners[0]!.version = NEW_COMMIT;
        s.runners[0]!.last_seen_at = Date.now();
      },
    }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("step 8/9");
      expect(r.stderr).toContain("database migration");
      expect(r.stderr).toContain("the factory remains halted");
      expect(state.halted).toBe(true);
      expect(log.resumes).toBe(0);
    });
  });

  test("stops before deploy if work appears after preflight on a config change", async () => {
    await withRolloutFactory({
      config_hash: DIFFERENT_CONFIG_HASH,
      onHalt: (s) => {
        s.jobs.push({ id: 77, ticket_id: 200, kind: "build", state: "queued", config_hash: DIFFERENT_CONFIG_HASH });
      },
      onDeploy: (s) => { s.commit = NEW_COMMIT; },
    }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("step 5/9");
      expect(r.stderr).toContain("work appeared after preflight");
      expect(r.stderr).toContain("J77");
      expect(r.stderr).toContain("the factory remains halted");
      expect(log.deploys).toBe(0);
      expect(log.resumes).toBe(0);
      expect(state.halted).toBe(true);
    });
  });

  test("refuses rollback in preflight when DB migration is newer than checkout, and ignores inherited FACTORY_KEY", async () => {
    const cur = await latestMigration();
    await withRolloutFactory({
      config_hash: LOCAL_CONFIG_HASH,
      migration: cur + 1,
    }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("newer than this checkout");
      expect(log.halts).toEqual([]);
      expect(log.deploys).toBe(0);
      expect(state.halted).toBe(false);
    });

    await withRolloutFactory({
      config_hash: LOCAL_CONFIG_HASH,
      onDeploy: (s) => {
        s.commit = NEW_COMMIT;
        s.runners[0]!.version = NEW_COMMIT;
        s.runners[0]!.last_seen_at = Date.now();
      },
    }, async (url, state, log) => {
      const r = await runRollout(url, { extraEnv: { FACTORY_KEY: "shared-caller-key" } });
      expect(r.status).toBe(0);
      expect(log.halts).toHaveLength(1);
      expect(log.resumes).toBe(1);
      expect(state.halted).toBe(false);
    });
  });

  // A config-changing rollout during which a ticket is approved (#339, approve while halted),
  // started by an operator with explicit options.
  const OPERATOR_ARGS = ["--commit", NEW_COMMIT, "--by", "coordinator"];
  const deployWithStrandedJob = (s: FakeState) => {
    s.commit = NEW_COMMIT;
    s.config_hash = LOCAL_CONFIG_HASH;
    s.runners[0]!.version = NEW_COMMIT;
    s.runners[0]!.last_seen_at = Date.now();
    s.tickets.push({ id: 188, phase: "review", title: "approved while halted", spec_hash: "abc123spec" });
    s.jobs.push({ id: 88, ticket_id: 188, kind: "review", state: "queued", config_hash: DIFFERENT_CONFIG_HASH });
  };

  test("a job queued under the old config during the deploy: stops at verify, no resume, prints the way out", async () => {
    await withRolloutFactory({ config_hash: DIFFERENT_CONFIG_HASH, onDeploy: deployWithStrandedJob }, async (url, state, log) => {
      const r = await runRollout(url, { args: OPERATOR_ARGS });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("step 8/9");
      expect(r.stderr).toContain("queued under the old config");
      expect(r.stderr).toContain("J88(T188)");
      expect(r.stderr).toContain(`the factory remains halted, on commit ${NEW_COMMIT}`);
      expect(r.stderr).toContain("  scripts/factory stop 188\n  scripts/factory approve 188 abc123spec\n");
      expect(r.stderr).toContain(`\n  scripts/deploy/deploy.sh rollout --commit ${NEW_COMMIT} --by coordinator\n`);
      expect(log.halts).toEqual([`rollout ${NEW_COMMIT.slice(0, 7)} by coordinator`]);
      expect(log.deploys).toBe(1);
      expect(log.resumes).toBe(0);
      expect(state.halted).toBe(true);
      expect(r.stdout + r.stderr).not.toContain(SECRET_TOKEN);
    });
  });

  test("after stop and approve (the job queued under the new config), a second run verifies and resumes", async () => {
    await withRolloutFactory({ config_hash: DIFFERENT_CONFIG_HASH, onDeploy: deployWithStrandedJob }, async (url, state, log) => {
      const first = await runRollout(url, { args: OPERATOR_ARGS });
      expect(first.status).toBe(1);
      state.jobs = [{ id: 89, ticket_id: 188, kind: "review", state: "queued", config_hash: LOCAL_CONFIG_HASH }];
      // The printed command, as printed (runRollout's own --by comes first and is overridden).
      const printed = /\n {2}scripts\/deploy\/deploy\.sh rollout (.*)\n/.exec(first.stderr)?.[1];
      expect(printed).toBeDefined();
      const r = await runRollout(url, { args: printed!.split(" ") });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("step 4/9: already halted");
      expect(r.stdout).toContain("step 6/9: Worker already runs commit");
      expect(r.stdout).toContain("step 7/9: all enabled runners already report");
      expect(log.halts).toHaveLength(1);
      expect(log.deploys).toBe(1);
      expect(log.resumes).toBe(1);
      expect(state.halted).toBe(false);
    });
  });

  // The drain rule's phases, each in both copies of the query: at preflight, and after the halt.
  const fullDeploy = (s: FakeState) => {
    s.commit = NEW_COMMIT;
    s.config_hash = LOCAL_CONFIG_HASH;
    s.runners[0]!.version = NEW_COMMIT;
    s.runners[0]!.last_seen_at = Date.now();
  };

  test.each(["build", "ci", "review", "queued", "merge", "merging"])("on a config change a ticket in %s refuses at preflight and after the halt", async (phase) => {
    await withRolloutFactory({ config_hash: DIFFERENT_CONFIG_HASH, tickets: [{ id: 130, phase, title: "busy" }] }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("rollout refused (nothing changed)");
      expect(r.stderr).toContain(`T130 (${phase})`);
      expect(log.halts).toEqual([]);
      expect(state.halted).toBe(false);
    });
    await withRolloutFactory({
      config_hash: DIFFERENT_CONFIG_HASH,
      onHalt: (s) => { if (s.tickets.length === 0) s.tickets.push({ id: 131, phase, title: "arrived" }); },
      onDeploy: fullDeploy,
    }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`work appeared after preflight (T131(${phase}))`);
      expect(log.deploys).toBe(0);
      expect(log.resumes).toBe(0);
      expect(state.halted).toBe(true);
    });
  });

  test.each([
    ["an archived ticket in build", { id: 140, phase: "build", title: "old", archived: 1 }],
    ["an archived ticket in merging", { id: 141, phase: "merging", title: "old", archived: 1 }],
    ["a ticket in owner", { id: 142, phase: "owner", title: "waits for the owner" }],
    ["a ticket in idle", { id: 143, phase: "idle", title: "not approved" }],
  ])("on a config change %s does not hold the rollout", async (_name, ticket) => {
    await withRolloutFactory({ config_hash: DIFFERENT_CONFIG_HASH, tickets: [ticket], onDeploy: fullDeploy }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      expect(log.deploys).toBe(1);
      expect(log.resumes).toBe(1);
      expect(state.halted).toBe(false);
    });
  });

  test.each([
    ["halt", "4/9", (_s: FakeState) => {}],
    ["resume", "9/9", fullDeploy],
  ] as const)("a %s that never answers stops the rollout at step %s with the halt state unknown", async (call, step, onDeploy) => {
    await withRolloutFactory({ config_hash: LOCAL_CONFIG_HASH, hang: call, onDeploy }, async (url, _state, log) => {
      const start = Date.now();
      const r = await runRollout(url, { extraEnv: { ROLLOUT_CALL_TIMEOUT_S: RUNS_OUT_S, ...defaultAnHour(30_000) } }); // its default hangs
      expect(Date.now() - start).toBeLessThan(STUCK_MS);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`rollout stopped at step ${step}: scripts/factory ${call} failed or did not answer within ${RUNS_OUT_S}s`);
      expect(r.stderr).toContain("the factory's halt state is unknown: read it with `scripts/factory get factory`");
      expect(log.resumes).toBe(0);
      expect(log.deploys).toBe(call === "halt" ? 0 : 1);
      expect(r.stdout + r.stderr).not.toContain(SECRET_TOKEN);
    });
  });

  test("a halt that was taken but timed out: a rerun reads the halt, continues and resumes", async () => {
    await withRolloutFactory({ config_hash: LOCAL_CONFIG_HASH, hang: "halt", hangTaken: true, onDeploy: fullDeploy }, async (url, state, log) => {
      const first = await runRollout(url, { extraEnv: { ROLLOUT_CALL_TIMEOUT_S: RUNS_OUT_S } });
      expect(first.status).toBe(1);
      expect(first.stderr).toContain("Running `scripts/deploy/deploy.sh rollout --by tester` reads it first");
      expect(state.halted).toBe(true);
      delete state.hang;
      const r = await runRollout(url);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("step 4/9: already halted");
      expect(log.halts).toHaveLength(1);
      expect(log.deploys).toBe(1);
      expect(log.resumes).toBe(1);
      expect(state.halted).toBe(false);
    });
  });

  test("a resume that was taken but timed out: a rerun does not halt again, verifies and finishes", async () => {
    await withRolloutFactory({ config_hash: LOCAL_CONFIG_HASH, hang: "resume", hangTaken: true, onDeploy: fullDeploy }, async (url, state, log) => {
      const first = await runRollout(url, { extraEnv: { ROLLOUT_CALL_TIMEOUT_S: RUNS_OUT_S } });
      expect(first.status).toBe(1);
      expect(first.stderr).toContain("step 9/9");
      expect(state.halted).toBe(false);
      delete state.hang;
      const r = await runRollout(url);
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("an earlier run resumed; verifying only");
      expect(r.stdout).toContain("step 9/9: already resumed");
      expect(log.halts).toHaveLength(1);
      expect(log.deploys).toBe(1);
      expect(log.resumes).toBe(1);
      expect(state.halted).toBe(false);
    });
  });

  // An answer without its lists is a failed read, not "none": anything but the server may answer.
  const without = (body: unknown, key: string) => {
    const b = { ...(body as Record<string, unknown>) };
    delete b[key];
    return b;
  };
  const unhalted = (body: unknown) => {
    const b = body as { factory: Record<string, unknown> };
    return { ...b, factory: without(b.factory, "halted") };
  };
  const factoryWithout = (change: (body: unknown) => unknown, when: (s: FakeState) => boolean = () => true) =>
    (what: string, body: unknown, s: FakeState) => what === "GET /factory" && when(s) ? change(body) : body;
  const unenabled = (body: unknown) => {
    const b = body as { runners: unknown[] };
    return { ...b, runners: b.runners.map((r) => without(r, "enabled")) };
  };

  test.each<[string, unknown]>([["{}", {}], ["[]", []], ['{"rows":null}', { rows: null }], ['{"rows":{}}', { rows: {} }]])(
    "step 5: a query for leased jobs answered %s is a failed query: after 5 the factory stays halted, nothing deployed", async (_name, reply) => {
      await withRolloutFactory({
        jobs: [{ id: 75, ticket_id: 135, kind: "build", state: "leased" }],
        answer: (what, body) => what.includes("state = 'leased'") ? reply : body,
        onDeploy: fullDeploy,
      }, async (url, state, log) => {
        const r = await runRollout(url);
        expect(r.status).toBe(1);
        expect(r.stderr.split("failed to query leased jobs (the answer has no list of rows)").length - 1).toBe(5);
        expect(r.stderr).toContain("rollout stopped at step 5/9: failed to query leased jobs (the answer has no list of rows); the factory remains halted");
        expect(log.halts).toHaveLength(1);
        expect(log.deploys).toBe(0);
        expect(state.halted).toBe(true);
      });
    });

  test.each<[string, Partial<FakeState>, string]>([
    ["no rows for the schema version (the database is newer)",
      { migration: 1_000_000, answer: (what, body) => what.includes("schema_migrations") ? {} : body }, "the answer has no list of rows"],
    ["a schema version that is no number",
      { answer: (what, body) => what.includes("schema_migrations") ? { rows: [{ v: "x" }] } : body }, "database schema version is \"x\", not a number"],
    ["no schema version row (the database is newer)",
      { migration: 1_000_000, answer: (what, body) => what.includes("schema_migrations") ? { rows: [] } : body }, "not a number"],
    ["a null schema version (the database is newer)",
      { migration: 1_000_000, answer: (what, body) => what.includes("schema_migrations") ? { rows: [{ v: null }] } : body }, "not a number"],
    ["no rows for the config change's jobs (a job queued)", {
      config_hash: DIFFERENT_CONFIG_HASH,
      jobs: [{ id: 76, ticket_id: 136, kind: "build", state: "queued" }],
      answer: (what, body) => what.includes("FROM jobs WHERE state IN") ? {} : body,
    }, "the answer has no list of rows"],
    ["no rows for the config change's tickets (a ticket in ci)", {
      config_hash: DIFFERENT_CONFIG_HASH,
      tickets: [{ id: 137, phase: "ci", title: "wait for checks" }],
      answer: (what, body) => what.includes("FROM tickets WHERE archived = 0") ? {} : body,
    }, "the answer has no list of rows"],
    ["no runners", { answer: factoryWithout((b) => without(b, "runners")) }, "the answer has no list of runners"],
    ["a runner without enabled", { answer: factoryWithout(unenabled) }, "the answer does not say whether each runner is enabled"],
    ["no halted", { answer: factoryWithout(unhalted) }, "the answer does not say whether the factory is halted"],
    ["halted: 0", {
      answer: factoryWithout((b) => {
        const body = b as { factory: Record<string, unknown> };
        return { ...body, factory: { ...body.factory, halted: 0 } };
      }),
    }, "the answer does not say whether the factory is halted"],
  ])("preflight: %s: refused, no halt", async (_name, init, says) => {
    await withRolloutFactory({ ...init, onDeploy: fullDeploy }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("rollout refused (nothing changed)");
      expect(r.stderr).toContain(says);
      expect(log.halts).toEqual([]);
      expect(log.deploys).toBe(0);
      expect(state.halted).toBe(false);
    });
  });

  // An answer without its list is a failed read: retried, and named with the read once it has failed 5 times.
  test.each<[string, Partial<FakeState>, string, string]>([
    ["no rows for the config change's jobs (a job queued meanwhile)", {
      config_hash: DIFFERENT_CONFIG_HASH,
      onHalt: (s) => { s.jobs.push({ id: 78, ticket_id: 138, kind: "build", state: "queued", config_hash: DIFFERENT_CONFIG_HASH }); },
      answer: (what, body, s) => s.halted && what.includes("FROM jobs WHERE state IN") ? {} : body,
    }, "query POST /factory/sql", "the answer has no list of rows"],
    ["no runners", { answer: factoryWithout((b) => without(b, "runners"), (s) => s.halted) }, "read GET /factory", "the answer has no list of runners"],
  ])("after the halt: %s: stops at step 5, halted, nothing deployed", async (_name, init, read, says) => {
    await withRolloutFactory({ ...init, onDeploy: fullDeploy }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`rollout stopped at step 5/9: failed to ${read} (${says}); the factory remains halted`);
      expect(log.halts).toHaveLength(1);
      expect(log.deploys).toBe(0);
      expect(state.halted).toBe(true);
    });
  });

  // Once the Worker runs the new commit, GET /factory answers without runners from its nth answer on:
  // the 1st is deploy's own wait for the commit, the 2nd step 7's first look.
  test.each<[string, number, (s: FakeState) => void, string]>([
    ["step 7's first look", 2, (s) => { s.commit = NEW_COMMIT; }, "rollout stopped at step 7/9: failed to read runner versions from GET /factory"],
    ["step 7's wait", 3, (s) => { s.commit = NEW_COMMIT; }, "rollout stopped at step 7/9: timed out waiting for runners (the answer has no list of runners)"],
    ["step 8", 3, fullDeploy, "rollout stopped at step 8/9: the answer has no list of runners; the factory remains halted"],
  ])("no runners on the new commit, from %s on: stops there, halted, no resume", async (_name, from, onDeploy, says) => {
    let answers = 0;
    await withRolloutFactory({
      onDeploy,
      answer: factoryWithout((b) => without(b, "runners"), (s) => s.commit === NEW_COMMIT && ++answers >= from),
    }, async (url, state, log) => {
      const r = await runRollout(url, { extraEnv: { ROLLOUT_RUNNER_WAIT_S: RUNS_OUT_S } });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(says);
      expect(log.deploys).toBe(1);
      expect(log.resumes).toBe(0);
      expect(state.halted).toBe(true);
    });
  });

  // T249: a runner without enabled is a failed read, not a disabled runner left behind; counted as the table above.
  test.each<[string, number, (s: FakeState) => void, string]>([
    ["step 7's first look", 2, (s) => { s.commit = NEW_COMMIT; }, "rollout stopped at step 7/9: failed to read runner versions from GET /factory"],
    ["step 7's wait", 3, (s) => { s.commit = NEW_COMMIT; }, "rollout stopped at step 7/9: timed out waiting for runners (the answer does not say whether each runner is enabled)"],
    ["step 8", 3, fullDeploy, "rollout stopped at step 8/9: the answer does not say whether each runner is enabled; the factory remains halted"],
  ])("runners without enabled on the new commit, from %s on: stops there, halted, no resume", async (_name, from, onDeploy, says) => {
    let answers = 0;
    await withRolloutFactory({
      onDeploy,
      answer: factoryWithout(unenabled, (s) => s.commit === NEW_COMMIT && ++answers >= from),
    }, async (url, state, log) => {
      const r = await runRollout(url, { extraEnv: { ROLLOUT_RUNNER_WAIT_S: RUNS_OUT_S } });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(says);
      expect(r.stdout).not.toContain("rollout complete");
      expect(log.deploys).toBe(1);
      expect(log.resumes).toBe(0);
      expect(state.halted).toBe(true);
    });
  });

  // T249: step 8 says whether the factory is halted as it last read it.
  test("step 8: not halted, on the commit already, its read failing: says an earlier run resumed it", async () => {
    await withRolloutFactory({
      commit: NEW_COMMIT,
      runners: [{ id: 1, name: "leo-mac", enabled: true, limited: false, last_seen_at: Date.now(), version: NEW_COMMIT }],
      failFactory: (poll) => poll === 3,
    }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("rollout stopped at step 8/9: GET /factory answered HTTP 503; the factory is not halted (an earlier run resumed it)");
      expect(log).toMatchObject({ halts: [], deploys: 0, resumes: 0 });
      expect(state.halted).toBe(false);
    });
  });

  test("step 8: resumed by someone else during the deploy: says the factory is not halted", async () => {
    await withRolloutFactory({ onDeploy: (s) => { fullDeploy(s); s.halted = false; } }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("factory is no longer halted by this rollout");
      expect(r.stderr).toContain(`the factory is not halted, on commit ${NEW_COMMIT}`);
      expect(r.stderr).not.toContain("remains halted");
      expect(log.resumes).toBe(0);
      expect(state.halted).toBe(false);
    });
  });

  test.each<[string, NonNullable<FakeState["answer"]>, string]>([
    ["faults", (what, body) => what === "GET /faults" ? {} : body, "faults"],
    ["rows for the stranded jobs", (what, body) => what.includes("json_extract") ? {} : body, "rows"],
  ])("step 8: no %s: stops at step 8, no resume", async (_name, answer, list) => {
    await withRolloutFactory({ onDeploy: fullDeploy, answer }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`rollout stopped at step 8/9: the answer has no list of ${list}; the factory remains halted`);
      expect(log.resumes).toBe(0);
      expect(state.halted).toBe(true);
    });
  });

  // T417: step 9 resumes unless main is red, in one step on the server (scripts/factory resume unless-red). Main red,
  // the rollout is complete: the factory stays halted, and resumes by itself once main is green.
  const RED = "deploy.sh: rollout: main is red: the factory stays halted, and resumes by itself once main is green; there is nothing left to run\n";
  const UNLESS_RED = { unless_red: true, if_halt: expect.any(Number) };
  const NOTE = `rollout ${NEW_COMMIT.slice(0, 7)} by tester`;
  test.each<[string, () => Partial<FakeState>]>([
    // After the first check has read the factory not halted: the rollout's halt takes over the red main's.
    ["between the first check and the halt", () => ({
      onDeploy: fullDeploy,
      answer: (what, body, s) => { if (what === "GET /factory" && !s.halted && !s.main_red) s.readMain("fail"); return body; },
    })],
    ["while it drains", () => ({
      jobs: [{ id: 61, ticket_id: 121, kind: "build", state: "leased" }],
      onSqlLeasedPoll: (poll, s) => { if (poll === 1) s.readMain("fail"); else s.jobs = []; },
      onDeploy: fullDeploy,
    })],
    ["as it deploys", () => ({ onDeploy: (s) => { fullDeploy(s); s.readMain("fail"); } })],
    ["just after the resume", () => ({ onDeploy: fullDeploy, onResume: (s) => s.readMain("fail") })],
  ])("main turns red %s: the rollout is complete, and the factory stays halted because main is red", async (_name, init) => {
    await withRolloutFactory(init(), async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("deploy.sh: rollout complete — commit");
      expect(r.stdout.endsWith(RED)).toBe(true);
      expect(log.halts).toEqual([NOTE]);
      expect(log.deploys).toBe(1);
      expect(log.resumeBodies).toEqual([UNLESS_RED]);
      expect(state).toMatchObject({ halted: true, halt_reason: "baseline", main_red: true });
      expect(r.stdout + r.stderr).not.toContain(SECRET_TOKEN);
    });
  });

  test("main red and green again before the end: the rollout resumes the factory, as on a green main", async () => {
    await withRolloutFactory({
      jobs: [{ id: 62, ticket_id: 122, kind: "build", state: "leased" }],
      onSqlLeasedPoll: (poll, s) => { if (poll === 1) s.readMain("fail"); else s.jobs = []; },
      onDeploy: (s) => { fullDeploy(s); s.readMain("pass"); },
    }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      expect(r.stdout).toMatch(/deploy\.sh: rollout complete — commit [^\n]*\n$/);
      expect(r.stdout).not.toContain("main is red");
      expect(log.resumeBodies).toEqual([UNLESS_RED]);
      expect(state).toMatchObject({ halted: false, main_red: false });
    });
  });

  test("stopped half way with main red: a second run completes, the factory halted because main is red; a third is refused", async () => {
    await withRolloutFactory({ onDeploy: (s) => { fullDeploy(s); s.readMain("fail"); } }, async (url, state, log) => {
      const first = await runRollout(url, { extraEnv: { WRANGLER_EXIT: "1" } });
      expect(first.status).toBe(1);
      expect(first.stderr).toContain("rollout stopped at step 6/9: the Worker deploy failed; the factory remains halted");
      expect(state).toMatchObject({ halted: true, halt_reason: "owner", main_red: true });
      expect(log.resumes).toBe(0);

      const second = await runRollout(url);
      expect(second.stderr).toBe("");
      expect(second.status).toBe(0);
      expect(second.stdout).toContain("step 4/9: already halted");
      expect(second.stdout.endsWith(RED)).toBe(true);
      expect(log.resumeBodies).toEqual([UNLESS_RED]);
      expect(state).toMatchObject({ halted: true, halt_reason: "baseline" });

      const third = await runRollout(url);
      expect(third.status).toBe(1);
      expect(third.stderr).toBe("deploy.sh: rollout refused (nothing changed): factory is already halted because main is red; run rollout once main is green: the factory then resumes by itself\n");
      expect(log.halts).toEqual([NOTE]);
      expect(log.deploys).toBe(1);
      expect(log.resumes).toBe(1);
      expect(state).toMatchObject({ halted: true, halt_reason: "baseline" });
    });
  });

  test.each<[string, (s: FakeState) => void, string]>([
    ["by the owner", (s) => Object.assign(s, { halted: true, halt_reason: "owner", halt_seq: 500, halt_note: "investigating incident" }), "owner"],
    ["for a broken invariant", (s) => Object.assign(s, { halted: true, halt_reason: "invariant", halt_seq: 500, halt_note: null }), "invariant"],
  ])("step 9: halted %s just after the resume: fails, as before", async (_name, halt, reason) => {
    await withRolloutFactory({ onDeploy: fullDeploy, onResume: halt }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("rollout step 9/9 post-resume check failed: factory is still halted after resume");
      expect(r.stdout).not.toContain("rollout complete");
      expect(log.resumeBodies).toEqual([UNLESS_RED]);
      expect(state).toMatchObject({ halted: true, halt_reason: reason });
    });
  });

  test("an earlier rollout's halt: the refusal names scripts/factory resume unless-red", async () => {
    await withRolloutFactory({ halted: true, halt_reason: "owner", halt_seq: 50, halt_note: "rollout 1111111 by someone" }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("factory is already halted by an earlier rollout (note: \"rollout 1111111 by someone\"); check its status and run `scripts/factory resume unless-red` before starting a new rollout");
      expect(log).toMatchObject({ halts: [], deploys: 0, resumes: 0 });
      expect(state.halted).toBe(true);
    });
  });

  test("this rollout's own halt, refused on a config change: says to undo it with scripts/factory resume unless-red", async () => {
    await withRolloutFactory({
      config_hash: DIFFERENT_CONFIG_HASH,
      halted: true, halt_reason: "owner", halt_seq: 50, halt_note: NOTE,
      jobs: [{ id: 63, ticket_id: 123, kind: "build", state: "queued" }],
    }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("rollout refused (the factory remains halted; undo with `scripts/factory resume unless-red`)");
      expect(log).toMatchObject({ halts: [], deploys: 0, resumes: 0 });
      expect(state.halted).toBe(true);
    });
  });

  // T419: step 9 resumes only the halt step 8 found to be this rollout's, by its number. A Halt the owner sets meanwhile
  // changes nothing in the factory, only the log has it: the server refuses the resume, and the factory stays halted.
  const OWNERS = "deploy.sh: rollout: a Halt was set during the rollout: the factory stays halted until you run `scripts/factory resume unless-red`\n";
  // Step 8's last read: the note of the halt in force, once the Worker runs the new commit.
  const afterLastCheck = (then: (s: FakeState) => void): NonNullable<FakeState["answer"]> => (what, body, s) => {
    if (what.startsWith("SELECT payload FROM events") && s.commit === NEW_COMMIT) then(s);
    return body;
  };
  // The owner's command, scripts/factory resume ..., against the stand-in.
  const resumeAs = async (url: string, ...args: string[]) => {
    const { execFile } = await import("node:child_process");
    const dir = mkdtempSync(join(tmpdir(), "deploy-owner-"));
    try {
      writeFileSync(join(dir, "owner-token"), `${SECRET_TOKEN}\n`, { mode: 0o600 });
      return await new Promise<{ status: number; stdout: string }>((resolve) => {
        execFile(process.execPath, [new URL("../factory", import.meta.url).pathname, "resume", ...args],
          { env: { PATH: process.env.PATH ?? "", FACTORY_URL: url, FACTORY_TOKEN_FILE: join(dir, "owner-token") } },
          (e, stdout) => resolve({ status: e === null ? 0 : Number(e.code), stdout }));
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  test.each<[string, () => Partial<FakeState>, boolean]>([
    ["while it drains", () => ({
      jobs: [{ id: 64, ticket_id: 124, kind: "build", state: "leased" }],
      onSqlLeasedPoll: (poll, s) => { if (poll === 1) s.press("lunch"); else s.jobs = []; },
      onDeploy: fullDeploy,
    }), false],
    ["as it deploys", () => ({ onDeploy: (s) => { fullDeploy(s); s.press("lunch"); } }), false],
    ["after its last check", () => ({ onDeploy: fullDeploy, answer: afterLastCheck((s) => s.press("lunch")) }), false],
    ["as it deploys, with main red too", () => ({ onDeploy: (s) => { fullDeploy(s); s.readMain("fail"); s.press("lunch"); } }), true],
  ])("a Halt set %s: the rollout is complete, and the factory stays halted, his", async (_name, init, red) => {
    await withRolloutFactory(init(), async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      expect(r.stdout).toMatch(/deploy\.sh: rollout complete — commit [^\n]*\n/);
      expect(r.stdout.endsWith(OWNERS)).toBe(true);
      expect(r.stdout).not.toContain("halted-since");
      expect(r.stdout).not.toContain("main is red");
      expect(log.halts).toEqual([NOTE]);
      expect(log.deploys).toBe(1);
      expect(log.resumeBodies).toEqual([{ unless_red: true, if_halt: state.halt_seq }]);
      expect(state).toMatchObject({ halted: true, halt_reason: "owner", halt_note: NOTE, main_red: red });
      expect(state.pressed).toHaveLength(1);
      // The command it names ends his halt; with main red, it hands it to the red main, and says so.
      const his = await resumeAs(url, "unless-red");
      expect(his.status).toBe(0);
      if (red) {
        expect(his.stdout).toContain("main is red: the factory stays halted, and resumes by itself once main is green");
        expect(state).toMatchObject({ halted: true, halt_reason: "baseline" });
      } else {
        expect(state.halted).toBe(false);
      }
      expect(r.stdout + r.stderr).not.toContain(SECRET_TOKEN);
    });
  });

  test("stopped half way, then a Halt: a second run and a third are complete, and the factory stays halted, his", async () => {
    await withRolloutFactory({ onDeploy: fullDeploy }, async (url, state, log) => {
      const first = await runRollout(url, { extraEnv: { WRANGLER_EXIT: "1" } });
      expect(first.status).toBe(1);
      expect(first.stderr).toContain("rollout stopped at step 6/9: the Worker deploy failed; the factory remains halted");
      expect(log.resumes).toBe(0);
      state.press("lunch");
      const rollout = state.halt_seq;
      for (const again of [await runRollout(url), await runRollout(url)]) {
        expect(again.stderr).toBe("");
        expect(again.status).toBe(0);
        expect(again.stdout).toContain("step 4/9: already halted");
        expect(again.stdout).toContain("deploy.sh: rollout complete — commit");
        expect(again.stdout.endsWith(OWNERS)).toBe(true);
        expect(again.stdout).not.toContain("halted-since");
      }
      expect(log.halts).toEqual([NOTE]);
      expect(log.deploys).toBe(1);
      expect(log.resumeBodies).toEqual([{ unless_red: true, if_halt: rollout }, { unless_red: true, if_halt: rollout }]);
      expect(state).toMatchObject({ halted: true, halt_reason: "owner", halt_seq: rollout, halt_note: NOTE });
    });
  });

  test("an invariant's halt after the last check: the refused resume stops step 9, as before", async () => {
    await withRolloutFactory({ onDeploy: fullDeploy, answer: afterLastCheck((s) => { s.halt_reason = "invariant"; }) }, async (url, state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("rollout stopped at step 9/9: scripts/factory resume failed or did not answer within 30s; the factory's halt state is unknown");
      expect(r.stdout).not.toContain("rollout complete");
      expect(r.stdout).not.toContain("a Halt was set");
      expect(log.resumeBodies).toEqual([{ unless_red: true, if_halt: state.halt_seq }]);
      expect(state).toMatchObject({ halted: true, halt_reason: "invariant" });
    });
  });

  test("step 9: no halted after the resume: fails", async () => {
    await withRolloutFactory({ onDeploy: fullDeploy, answer: factoryWithout(unhalted, (s) => s.commit === NEW_COMMIT && !s.halted) }, async (url, _state, log) => {
      const r = await runRollout(url);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("rollout step 9/9 post-resume check failed: the answer does not say whether the factory is halted");
      expect(log.resumes).toBe(1);
    });
  });
});
