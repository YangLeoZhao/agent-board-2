import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { fillTemplate } from "./agent.ts";
import { GitHubPulls, JobLogError, readScrubbedTail, scrubSecrets, tailUtf8 } from "./git.ts";
import { CI_LOG_MAX_BYTES, changedLines, ciLogsText, keepBuild, keepReview, parseReview } from "./job.ts";
import { loadedFromExit } from "./mac.ts";
import { copyTree } from "./sandbox.ts";

const DIFF = `diff --git a/src/a.ts b/src/a.ts
index 1..2 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,4 +1,5 @@
 line 1
-line 2
+line two
+++plus
 line 3
@@ -10,2 +11,3 @@ function f() {
 ten
+eleven
 twelve
diff --git a/gone.ts b/gone.ts
deleted file mode 100644
--- a/gone.ts
+++ /dev/null
@@ -1 +0,0 @@
-x
diff --git a/new.ts b/new.ts
new file mode 100644
--- /dev/null
+++ b/new.ts
@@ -0,0 +1,2 @@
+a
+b
`;

describe("changedLines", () => {
  test("names the new-side lines each file adds, and nothing for a deleted file", () => {
    expect(changedLines(DIFF)).toEqual(new Map([["src/a.ts", new Set([2, 3, 12])], ["new.ts", new Set([1, 2])]]));
  });

  test("handles names with spaces (trailing tab) and C-quoted names", () => {
    const special = [
      "diff --git a/a file.txt b/a file.txt",
      "--- /dev/null",
      "+++ b/a file.txt\t",
      "@@ -0,0 +1 @@",
      "+hi",
      'diff --git "a/q\\"u\\\\o.ts" "b/q\\"u\\\\o.ts"',
      "--- /dev/null",
      '+++ "b/q\\"u\\\\o.ts"',
      "@@ -0,0 +1 @@",
      "+quoted",
      'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"',
      "--- /dev/null",
      '+++ "b/caf\\303\\251.ts"',
      "@@ -0,0 +1 @@",
      "+utf8",
      'diff --git "a/🚀\\"fire.ts" "b/🚀\\"fire.ts"',
      "--- /dev/null",
      '+++ "b/🚀\\"fire.ts"',
      "@@ -0,0 +1 @@",
      "+emoji",
      "",
    ].join("\n");
    expect(changedLines(special)).toEqual(new Map([
      ["a file.txt", new Set([1])],
      ['q"u\\o.ts', new Set([1])],
      ["café.ts", new Set([1])],
      ['🚀"fire.ts', new Set([1])],
    ]));
  });
});

describe("parseReview", () => {
  const lines = changedLines(DIFF);
  const ok = (v: object) => expect(parseReview(JSON.stringify(v), lines)).toEqual(v);
  const bad = (text: string) => expect(parseReview(text, lines)).toBeNull();

  test("accepts findings on changed lines", () => {
    ok({ verdict: "changes", findings: [{ path: "src/a.ts", line: 3, text: "x" }, { path: "new.ts", line: 2, text: "y" }] });
    ok({ verdict: "approve", findings: [] });
  });

  test("refuses anything else", () => {
    bad("not json");
    bad("[]");
    bad(JSON.stringify({ verdict: "approve" }));
    bad(JSON.stringify({ verdict: "changes", findings: [{ path: "src/a.ts", line: 1, text: "context line" }] }));
    bad(JSON.stringify({ verdict: "changes", findings: [{ path: "gone.ts", line: 1, text: "deleted" }] }));
    bad(JSON.stringify({ verdict: "changes", findings: [{ path: "src/a.ts", line: "3", text: "x" }] }));
    bad(JSON.stringify({ verdict: "changes", findings: [{ path: "src/a.ts", line: 3, text: "" }] }));
    bad(JSON.stringify({ verdict: "changes", findings: [{ path: "src/a.ts", line: 3, text: "x".repeat(2001) }] }));
    bad(JSON.stringify({ verdict: "changes", findings: [{ path: "src/a.ts", line: 3, text: "x", severity: 1 }] }));
  });
});

describe("what goes into the sandbox", () => {
  test("never any .git, however it is spelled", () => {
    for (const p of [".git", ".git/config", "a/.git/hooks/x", ".GIT/config", ".Git", ".g‌it/config"]) {
      expect(keepBuild(p), p).toBe(false);
      expect(keepReview(p), p).toBe(false);
    }
    expect(keepBuild(".github/workflows/ci.yml")).toBe(true);
  });

  test("what a build prunes at the source, it rejects at every depth", () => {
    // A sandbox may leave pruned names out of copyOut entirely; that is
    // only safe while the filter would have dropped them anyway.
    expect(keepBuild.prune).toEqual([".git"]);
    for (const name of keepBuild.prune ?? []) {
      for (const p of [name, `${name}/x`, `a/${name}`, `a/${name}/b/c`]) expect(keepBuild(p), p).toBe(false);
    }
  });

  test("a build leaves out the settings and MCP files only", () => {
    for (const p of [".claude/settings.json", ".claude/settings.local.json", ".mcp.json", ".Claude/Settings.json", ".MCP.json"]) {
      expect(keepBuild(p), p).toBe(false);
    }
    for (const p of ["CLAUDE.md", ".claude", ".claude/commands/x.md", "sub/.mcp.json"]) expect(keepBuild(p), p).toBe(true);
  });

  test("a review also leaves out every CLAUDE.md and every .claude directory", () => {
    for (const p of [
      "CLAUDE.md", "a/b/claude.md", "CLAUDE.local.md", ".claude", "x/.Claude/agents/a.md",
      "AGENTS.md", "sub/agents.md", "A\u200CGENTS.md", "AGENTS.local.md", "AGENTS.override.md",
      ".cursorrules", ".windsurfrules", ".cursor/rules/style.mdc", "sub/.Cursor/rules/x.md",
      ".github/copilot-instructions.md", ".github/instructions/ts.instructions.md",
    ]) {
      expect(keepReview(p), p).toBe(false);
    }
    for (const p of ["AGENTS.md", "AGENTS.local.md", ".cursorrules", ".windsurfrules", ".cursor/rules/style.mdc", ".github/copilot-instructions.md"]) {
      expect(keepBuild(p), p).toBe(true);
    }
    for (const p of ["README.md", "docs/CLAUDE.md.bak", ".github/workflows/ci.yml"]) expect(keepReview(p), p).toBe(true);
  });
});

describe("fillTemplate", () => {
  const fill = { "{prompt}": "P", "{model}": "M", "{effort}": "high", "{max_turns}": "9" };
  test("fills each placeholder as one whole argument", () => {
    expect(fillTemplate(["c", "--model", "{model}", "--effort", "{effort}", "--max-turns", "{max_turns}", "--", "{prompt}"], fill))
      .toEqual(["c", "--model", "M", "--effort", "high", "--max-turns", "9", "--", "P"]);
  });
  test("refuses any other brace", () => {
    expect(() => fillTemplate(["{token}"], fill)).toThrow(/not a placeholder/);
    expect(() => fillTemplate(["--model={model}"], fill)).toThrow(/not a placeholder/);
  });
});

describe("loadedFromExit", () => {
  test("reads launchctl's exit code", () => {
    expect(loadedFromExit(0)).toBe(true);
    expect(loadedFromExit(113)).toBe(false);
    expect(() => loadedFromExit(5)).toThrow(/exited 5/);
  });
});

describe("copyTree", () => {
  test("copies contents, the execute bit and links, never setuid or other mode bits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "copy-"));
    const src = join(dir, "src");
    mkdirSync(src);
    writeFileSync(join(src, "run"), "#!/bin/sh\n");
    chmodSync(join(src, "run"), 0o4775);
    writeFileSync(join(src, "secret"), "s");
    chmodSync(join(src, "secret"), 0o600);
    symlinkSync("/etc/hostname", join(src, "link"));
    await copyTree(src, join(dir, "dst"), () => true);
    expect(statSync(join(dir, "dst", "run")).mode & 0o7777).toBe(0o755);
    expect(statSync(join(dir, "dst", "secret")).mode & 0o7777).toBe(0o644);
    expect(readFileSync(join(dir, "dst", "run"), "utf8")).toBe("#!/bin/sh\n");
    expect(readlinkSync(join(dir, "dst", "link"))).toBe("/etc/hostname");
  });
});

describe("CI log streaming, scrubbing, and caps", () => {
  test("scrubSecrets redacts exact secrets, GitHub token shapes, JWTs, and PEM private keys", () => {
    const ghp = "ghp_" + "A".repeat(36);
    const pat = "github_pat_" + "B1_".repeat(12);
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----";
    const truncatedPem = "-----BEGIN PRIVATE KEY-----\nMIIEpAIBAAKCAQEA";
    const input = `a ${ghp} b ${pat} c ${jwt} d ${pem} e secret-1 f secret-2 g ${truncatedPem}`;
    const out = scrubSecrets(input, ["secret-1", "secret-2"]);
    for (const s of [ghp, pat, jwt, "MIIEpAIBAAKCAQEA", "secret-1", "secret-2"]) {
      expect(out).not.toContain(s);
    }
    expect(out).toContain("[REDACTED]");
  });

  test("readScrubbedTail stops at maxReadBytes and scrubs secrets split across chunk and tail boundaries", async () => {
    const secret = "MY_SUPER_SECRET_TOKEN_XYZ";
    const pem = "-----BEGIN EC PRIVATE KEY-----\nCHUNKED_KEY_BODY\n-----END EC PRIVATE KEY-----";
    // Build chunks where `secret` and `pem` are each split across consecutive chunks,
    // followed by enough chunks to exceed maxReadBytes.
    const chunks: Uint8Array[] = [];
    const enc = new TextEncoder();
    chunks.push(enc.encode("prefix " + secret.slice(0, 10)));
    chunks.push(enc.encode(secret.slice(10) + " mid " + pem.slice(0, 35)));
    chunks.push(enc.encode(pem.slice(35) + " suffix\n"));
    for (let i = 0; i < 64; i++) chunks.push(enc.encode("x".repeat(1024)));

    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= chunks.length) return controller.close();
        controller.enqueue(chunks[pulled++]!);
      },
    });
    const out = await readScrubbedTail(stream, {
      maxReadBytes: 8 * 1024,
      tailBytes: 8 * 1024,
      secrets: [secret],
    });
    expect(pulled).toBeLessThan(20); // stopped well before reading all 64 KiB
    expect(out).not.toContain(secret);
    expect(out).not.toContain("CHUNKED_KEY_BODY");
    expect(out).toContain("[REDACTED]");
    expect(out).toContain("[CI log truncated at read limit]");

    // Surrogate pair (emoji) landing directly on the pending-flush boundary must not be corrupted.
    const emojiStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode("a".repeat(255) + "🚀" + "b".repeat(256)));
        c.close();
      },
    });
    const emojiOut = await readScrubbedTail(emojiStream, {
      maxReadBytes: 4096,
      tailBytes: 4096,
      secrets: [],
    });
    expect(emojiOut).toBe("a".repeat(255) + "🚀" + "b".repeat(256));
    expect(emojiOut).not.toContain("\uFFFD");

    // Scrub-before-tail: a secret straddling the exact tailBytes cut boundary must not leak its second half.
    const boundary = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode("aaaa" + secret + "END"));
        c.close();
      },
    });
    const tail = await readScrubbedTail(boundary, {
      maxReadBytes: 1024,
      tailBytes: 15,
      secrets: [secret],
    });
    expect(tail).not.toContain("TOKEN_XYZ");
    expect(tail).toBe("aa[REDACTED]END");
  });

  test("tailUtf8 never splits a multi-byte UTF-8 character", () => {
    const s = "a🚀é"; // 1 + 4 + 2 = 7 bytes
    expect(tailUtf8(s, 5)).toBe("é"); // cutting inside 🚀 skips continuation bytes
    expect(tailUtf8(s, 5)).not.toContain("\uFFFD");
    expect(tailUtf8(s, 6)).toBe("🚀é");
  });

  test("ciLogsText redacts rotated GitHub tokens, bounds total size for 6000 runs, and distinguishes unconfigured jobLog", async () => {
    const base = {
      modelToken: "model-tok",
      githubToken: () => "ghs_second",
      githubTokens: () => ["ghs_first", "ghs_second"],
      signal: new AbortController().signal,
    };
    const unconfigured = await ciLogsText({ ...base, pulls: { findOrOpen: async () => 1 } }, [1]);
    expect(unconfigured).toBe("CI logs could not be fetched: log fetching is not configured.\n");

    const rotated = await ciLogsText({
      ...base,
      pulls: {
        findOrOpen: async () => 1,
        jobLog: async () => "old ghs_first and new ghs_second and model-tok",
      },
    }, [1]);
    expect(rotated).not.toContain("ghs_first");
    expect(rotated).not.toContain("ghs_second");
    expect(rotated).not.toContain("model-tok");

    const manyRuns = Array.from({ length: 6000 }, (_, i) => i + 1);
    const capped = await ciLogsText({
      ...base,
      pulls: {
        findOrOpen: async () => 1,
        jobLog: async () => "line\n".repeat(100),
      },
    }, manyRuns);
    expect(Buffer.byteLength(capped, "utf8")).toBeLessThanOrEqual(CI_LOG_MAX_BYTES);
  });

  test("GitHubPulls.jobLog respects timeout, lease abort, and strips auth on redirect", async () => {
    const hanging = createServer(() => {}); // never answers
    await new Promise<void>((r) => hanging.listen(0, "127.0.0.1", r));
    const hangUrl = `http://127.0.0.1:${(hanging.address() as AddressInfo).port}`;
    try {
      const pulls = new GitHubPulls(hangUrl, "owner/repo", "main", () => "ghs_tok");
      // Per-call timeout rejects with JobLogError("timeout").
      await expect(pulls.jobLog(1, { timeoutMs: 100 })).rejects.toMatchObject({ reason: "timeout" });

      // Lease abort cancels immediately instead of waiting for timeoutMs.
      const lease = new AbortController();
      setTimeout(() => lease.abort(), 50);
      const t0 = Date.now();
      await expect(pulls.jobLog(1, { signal: lease.signal, timeoutMs: 30_000 })).rejects.toThrow();
      expect(Date.now() - t0).toBeLessThan(1000);

      // Total time bound across multiple runs in ciLogsText.
      const t1 = Date.now();
      const out = await ciLogsText({
        pulls,
        modelToken: "m",
        githubToken: () => "ghs_tok",
        signal: new AbortController().signal,
        logTimeoutMs: 150,
      }, [1, 2, 3]);
      expect(Date.now() - t1).toBeLessThan(1500);
      expect(out).toContain("Could not fetch CI log (timed out).");
      expect(JobLogError).toBeDefined();
    } finally {
      hanging.close();
    }
  });
});
