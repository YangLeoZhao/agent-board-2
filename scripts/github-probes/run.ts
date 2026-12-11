// Runs probes one after another against the sandbox. Each probe signs in afresh,
// its cleanup runs whatever happened, and results.json is rewritten after every
// probe, so a probe that throws, or a run that dies, keeps what came before.
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { type App, type Exchange, type Minted, type Scope, mint, must } from "./github.ts";
import { type Ctx, type Outcome, type Probe, realClock, rest } from "./sandbox.ts";
import { scrub } from "./scrub.ts";

const execFileAsync = promisify(execFile);

async function runGitPush(
  repo: string,
  branch: string,
  files: Record<string, string>,
  token: string,
  secrets: readonly string[],
): Promise<{ exitCode: number; output: string }> {
  const dir = mkdtempSync(join(tmpdir(), "probe-git-"));
  const askpass = join(dir, "askpass.sh");
  const work = join(dir, "repo");
  try {
    writeFileSync(
      askpass,
      `#!/bin/sh\ncase "$1" in\n  *Username*) printf 'x-access-token\\n' ;;\n  *) printf '%s\\n' "$PROBE_GIT_TOKEN" ;;\nesac\n`,
    );
    chmodSync(askpass, 0o700);
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: askpass,
      PROBE_GIT_TOKEN: token,
    };
    const git = (args: string[], cwd?: string) =>
      execFileAsync("git", args, { cwd, env, timeout: 60_000, maxBuffer: 1024 * 1024 });
    await git(["clone", "--depth=1", "--branch", branch, `https://github.com/${repo}.git`, work]);
    await git(["config", "user.name", "github-probes"], work);
    await git(["config", "user.email", "github-probes@users.noreply.github.com"], work);
    for (const [rel, text] of Object.entries(files)) {
      const full = join(work, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, text);
    }
    await git(["add", "-A"], work);
    await git(["commit", "-m", "probe: git push"], work);
    try {
      const { stdout, stderr } = await git(["push", "origin", `HEAD:refs/heads/${branch}`], work);
      return { exitCode: 0, output: scrub(`${stdout}${stderr}`.trim(), secrets) };
    } catch (e: unknown) {
      const err = e as { code?: unknown; stdout?: string; stderr?: string; message?: string };
      const exitCode = typeof err.code === "number" ? err.code : 1;
      const raw = `${err.stdout ?? ""}${err.stderr ?? ""}`.trim() || err.message || "git push failed";
      return { exitCode, output: scrub(raw, secrets) };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface Config {
  api: string;
  repo: string;
  run: string;
  apps: { builder: App; reviewer: App };
  out: string;
  log(line: string): void;
  mask(secret: string): void;
}

export interface Result {
  name: string;
  assumption: string;
  status: Outcome["status"] | "error";
  observed: Outcome["observed"] | null;
  error: string | null;
  cleanup: string[];
  started: string;
  finished: string;
}

export function select(all: readonly Probe[], name: string): Probe[] {
  if (name === "all") return [...all];
  const one = all.find((p) => p.name === name);
  if (!one) throw new Error(`no probe named ${name}; choose all or one of: ${all.map((p) => p.name).join(", ")}`);
  return [one];
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function runProbes(cfg: Config, probes: readonly Probe[]): Promise<Result[]> {
  // The keys are not listed: a key that can sign is PEM, which scrub.ts removes by its shape.
  const secrets: string[] = [];
  const mask = (secret: string) => {
    cfg.mask(secret);
    secrets.push(secret);
  };
  const repoOnly: Scope = { repositories: [cfg.repo.slice(cfg.repo.indexOf("/") + 1)] };
  const results: Result[] = [];
  mkdirSync(join(cfg.out, "fixtures"), { recursive: true });
  for (const probe of probes) {
    const log: Exchange[] = [];
    const steps: (() => Promise<unknown>)[] = [];
    const minted: Minted[] = [];
    const signIn = async (app: "builder" | "reviewer", scope: Scope) => {
      const m = await mint(cfg.api, cfg.apps[app], scope, log, mask, Math.floor(Date.now() / 1000));
      minted.push(m);
      return m;
    };
    const result: Result = {
      name: probe.name,
      assumption: probe.assumption,
      status: "error",
      observed: null,
      error: null,
      cleanup: [],
      started: new Date().toISOString(),
      finished: "",
    };
    try {
      const builderMinted = await signIn("builder", repoOnly);
      const reviewerMinted = await signIn("reviewer", repoOnly);
      const ctx: Ctx = {
        repo: cfg.repo,
        run: cfg.run,
        builder: rest(builderMinted.client, cfg.repo),
        reviewer: rest(reviewerMinted.client, cfg.repo),
        clock: realClock,
        time: { pollMs: 3000, minute: 60_000 },
        defer: (step) => {
          steps.push(step);
        },
        mint: async (app, scope) => {
          const m = await signIn(app, scope);
          return { rest: rest(m.client, cfg.repo), grant: m.grant };
        },
        gitPush: (branchName, files) => runGitPush(cfg.repo, branchName, files, builderMinted.token, secrets),
      };
      const outcome = await probe.run(ctx);
      result.status = outcome.status;
      result.observed = outcome.observed;
    } catch (e) {
      result.error = message(e);
    } finally {
      for (const step of steps.reverse()) {
        try {
          await step();
        } catch (e) {
          result.cleanup.push(message(e));
        }
      }
      for (const m of minted) {
        try {
          must(await m.client.call("DELETE", "/installation/token"), 204);
        } catch (e) {
          result.cleanup.push(message(e));
        }
      }
    }
    result.finished = new Date().toISOString();
    results.push(scrub(result, secrets));
    const json = (v: unknown) => `${JSON.stringify(scrub(v, secrets), null, 2)}\n`;
    writeFileSync(join(cfg.out, "fixtures", `${probe.name}.json`), json(log));
    writeFileSync(join(cfg.out, "results.json"), json({ repo: cfg.repo, run: cfg.run, results }));
    const problems = [result.error, ...result.cleanup].filter((x) => x !== null).join("; ");
    const detail =
      (result.status === "answered" || result.status === "fail") && result.observed !== null
        ? ` ${JSON.stringify(result.observed)}`
        : "";
    cfg.log(scrub(`${probe.name}: ${result.status}${problems ? ` (${problems})` : ""}${detail}`, secrets));
  }
  return results;
}
