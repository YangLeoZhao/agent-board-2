import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { tempDir } from "./temp.ts";

const ROOT = resolve(new URL("../..", import.meta.url).pathname);
const SCRIPT = resolve(ROOT, "scripts/ci-key.sh");

function runKey(mode: string, flag?: string): string {
  const args = flag ? [mode, flag] : [mode];
  return execFileSync("bash", [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8" }).trim();
}

describe("scripts/ci-key.sh", () => {
  test.each(["model-check", "conformance", "graph"])("%s outputs a 64-hex SHA-256", (mode) => {
    expect(runKey(mode)).toMatch(/^[0-9a-f]{64}$/);
  });

  test("model-check inputs cover spec/, TLC tooling, ci-key.sh, and ci.yml, not core/ or server/", () => {
    const inputs = runKey("model-check", "--inputs");
    expect(inputs).toContain("spec/Ticket.tla");
    expect(inputs).toContain("scripts/tlc.sh");
    expect(inputs).toContain("scripts/tla2tools.lock");
    expect(inputs).toContain(".github/workflows/ci.yml");
    expect(inputs).not.toContain("core/");
    expect(inputs).not.toContain("server/");
  });

  test("conformance inputs cover spec/, core/, configs, and workflow, not server/ or runner/", () => {
    const inputs = runKey("conformance", "--inputs");
    expect(inputs).toContain("spec/Ticket.tla");
    expect(inputs).toContain("core/ticket.ts");
    expect(inputs).toContain("package-lock.json");
    expect(inputs).toContain("vitest.conformance.config.ts");
    expect(inputs).toContain("scripts/tlc-graphs.sh");
    expect(inputs).not.toContain("server/");
    expect(inputs).not.toContain("runner/");
  });

  test("graph inputs cover spec/ and all core/test/*.cfg files, not core/*.ts", () => {
    const inputs = runKey("graph", "--inputs");
    expect(inputs).toContain("spec/Ticket.tla");
    expect(inputs).toContain("core/test/Ticket.conf.cfg");
    expect(inputs).toContain("core/test/Queue.3t-noslot-strict.conf.cfg");
    expect(inputs).toContain("scripts/tlc-graphs.sh");
    expect(inputs).not.toContain("core/ticket.ts");
    expect(inputs).not.toContain("server/");
  });

  test("trust-markers rejects any range touching scripts/ci-key.sh or .github/ even if later restored, and trusts server/-only ranges (#140)", () => {
    const dir = tempDir("ci-key-trust-");
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }).trim();
    const trust = (base: string, head: string) =>
      spawnSync("bash", [SCRIPT, "trust-markers", base, head], { cwd: dir, encoding: "utf8" }).status;

    git("init", "-q");
    mkdirSync(join(dir, ".github/workflows"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "server"), { recursive: true });
    writeFileSync(join(dir, ".github/workflows/ci.yml"), "name: ci\n");
    writeFileSync(join(dir, "scripts/ci-key.sh"), "#!/usr/bin/env bash\n");
    writeFileSync(join(dir, "server/a.ts"), "export const a = 1;\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD");

    // 1. Server-only commit -> trusted (exit 0).
    writeFileSync(join(dir, "server/a.ts"), "export const a = 2;\n");
    git("commit", "-q", "-am", "server only");
    const serverHead = git("rev-parse", "HEAD");
    expect(trust(base, serverHead)).toBe(0);

    // 2. Commit touching scripts/ci-key.sh, then a second commit restoring it -> still untrusted (exit 1).
    git("checkout", "-q", base);
    writeFileSync(join(dir, "scripts/ci-key.sh"), "#!/usr/bin/env bash\n# tampered\n");
    git("commit", "-q", "-am", "touch ci-key");
    writeFileSync(join(dir, "scripts/ci-key.sh"), "#!/usr/bin/env bash\n");
    git("commit", "-q", "-am", "restore ci-key");
    const ciKeyRestored = git("rev-parse", "HEAD");
    expect(trust(base, ciKeyRestored)).toBe(1);

    // 3. Commit touching .github/workflows/ci.yml, then a second commit restoring it -> still untrusted (exit 1).
    git("checkout", "-q", base);
    writeFileSync(join(dir, ".github/workflows/ci.yml"), "name: tampered\n");
    git("commit", "-q", "-am", "touch workflow");
    writeFileSync(join(dir, ".github/workflows/ci.yml"), "name: ci\n");
    git("commit", "-q", "-am", "restore workflow");
    const ghRestored = git("rev-parse", "HEAD");
    expect(trust(base, ghRestored)).toBe(1);

    // 4. Merged topic branch that edited and restored scripts/ci-key.sh -> still untrusted (exit 1).
    git("checkout", "-q", "-b", "topic-tamper", base);
    writeFileSync(join(dir, "scripts/ci-key.sh"), "#!/usr/bin/env bash\n# topic tamper\n");
    git("commit", "-q", "-am", "topic touch ci-key");
    writeFileSync(join(dir, "scripts/ci-key.sh"), "#!/usr/bin/env bash\n");
    git("commit", "-q", "-am", "topic restore ci-key");
    git("checkout", "-q", "-b", "pr-head", serverHead);
    git("merge", "-q", "--no-ff", "topic-tamper", "-m", "merge topic");
    const mergedHead = git("rev-parse", "HEAD");
    expect(trust(base, mergedHead)).toBe(1);

    // 5. Evil merge: only the merge commit itself edits ci.yml -> untrusted (exit 1).
    git("checkout", "-q", "-b", "side", base);
    writeFileSync(join(dir, "server/b.ts"), "export const b = 1;\n");
    git("add", ".");
    git("commit", "-q", "-m", "side server");
    git("checkout", "-q", "-b", "evil", serverHead);
    git("merge", "-q", "--no-ff", "--no-commit", "side");
    writeFileSync(join(dir, ".github/workflows/ci.yml"), "name: evil\n");
    git("add", ".");
    git("commit", "-q", "-m", "evil merge");
    expect(trust(base, git("rev-parse", "HEAD"))).toBe(1);

    // 6. Main changed ci.yml, the PR merged main in, base = new main tip -> main's change does not count (exit 0).
    git("checkout", "-q", "-b", "main2", base);
    writeFileSync(join(dir, ".github/workflows/ci.yml"), "name: ci v2\n");
    git("commit", "-q", "-am", "main changes workflow");
    const main2 = git("rev-parse", "HEAD");
    git("checkout", "-q", "-b", "pr-synced", serverHead);
    git("merge", "-q", "--no-ff", "main2", "-m", "merge main");
    expect(trust(main2, git("rev-parse", "HEAD"))).toBe(0);
    // ...and a PR that has not merged main yet is not blamed for main's edit (exit 0).
    expect(trust(main2, serverHead)).toBe(0);

    // 7. Merge resolving ci.yml to the PR side, undoing main's change -> untrusted (exit 1).
    git("checkout", "-q", "-b", "pr-revert", serverHead);
    git("merge", "-q", "--no-ff", "--no-commit", "main2");
    git("checkout", serverHead, "--", ".github/workflows/ci.yml");
    git("commit", "-q", "-m", "merge main, keep old workflow");
    expect(trust(main2, git("rev-parse", "HEAD"))).toBe(1);

    // 8. Unknown base sha -> fails closed (exit 1).
    expect(trust("0".repeat(40), serverHead)).toBe(1);
  });
});
