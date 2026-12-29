import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { FactoryRow, RunnerRow } from "../../core/types.ts";
import type { RecoveryStatus } from "../../server/recovery.ts";
import { call, COMMIT, points, pointsDir, readPoint, recovery, silent, type Point } from "./point.ts";

const USAGE = "scripts/deploy/deploy.sh rollback [--point <file>] [--install-by-hand]";

export class Stop extends Error {}

export interface Hands {
  confirm(phrase: string, current: string | null, older: string): Promise<boolean>;
  deploy(commit: string): Promise<void>;
  // `idle`: halts the factory if it runs, and throws if a job is leased (an install would end it); asked before each install.
  runners(commit: string, behind: readonly string[], idle: () => Promise<void>): Promise<void>;
}

function time(name: string, seconds: number): number {
  const value = process.env[name];
  if (!value) return seconds * 1000;
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value) || !Number.isSafeInteger(Math.round(Number(value) * 1000))) {
    throw new Stop(`set ${name} to a non-negative number of seconds`);
  }
  return Number(value) * 1000;
}

export async function until<T>(ms: number, want: () => Promise<T | null>): Promise<T | null> {
  const poll = Math.max(10, time("ROLLOUT_POLL_S", 5));
  const deadline = performance.now() + ms;
  for (;;) {
    const result = await want();
    if (result !== null) return result;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return null;
    await setTimeout(Math.min(poll, remaining));
  }
}

// A read made again until it succeeds, for `ms`: what it read, or the last error's message.
async function reread<T extends object>(ms: number, read: () => Promise<T>): Promise<T | string> {
  let last = "no answer";
  const value = await until(ms, async () => {
    try {
      return await read();
    } catch (err) {
      last = (err as Error).message;
      return null;
    }
  });
  return value ?? last;
}

async function status(): Promise<RecoveryStatus> {
  const s = await recovery();
  if (typeof s === "string") throw new Stop(`${s}; check FACTORY_URL, the owner token and that the Worker answers`);
  return s;
}

// The status, or null: the Worker is dead. A read with no answer, or a 5xx, is made again for `ms`, and at least twice;
// any other answer stops, as `status` does.
async function alive(ms: number): Promise<RecoveryStatus | null> {
  let reads = 0;
  let last = "";
  const read = async (): Promise<RecoveryStatus | null> => {
    const s = await recovery();
    reads++;
    if (typeof s !== "string") return s;
    if (!silent(s)) throw new Stop(`${s}; check FACTORY_URL, the owner token and that the Worker answers`);
    last = s;
    return null;
  };
  const s = await until(ms, read) ?? (reads < 2 ? await read() : null);
  if (s === null) console.log(`The Worker answered none of ${reads} reads in ${ms / 1000} s (the last: ${last}): nobody can say whether the factory is halted.`);
  return s;
}

function unchangedDatabase(point: Point, s: RecoveryStatus): string[] {
  return s.migration !== point.migration || s.too_new
    ? [`the database changed (point migration ${point.migration}, live migration ${s.migration}, code migration ${s.code_migration}); use a database recovery procedure, not rollback`]
    : [];
}

function ready(point: Point, s: RecoveryStatus): void {
  const reasons = [...unchangedDatabase(point, s), ...s.refusals];
  if (!s.halted && !s.refusals.some((r) => r.startsWith("the factory is not halted"))) {
    reasons.push("the factory is not halted: halt it yourself before rollback");
  }
  if (reasons.length) throw new Stop(reasons.join("\n"));
}

async function request(method: string, path: string, body?: unknown): Promise<unknown> {
  const r = await call(method, path, body);
  if (r.status !== 200) throw new Stop(`${method} ${path} answered HTTP ${r.status}`);
  return r.body;
}

type Runner = Pick<RunnerRow, "id" | "name" | "enabled" | "version" | "last_seen_at"> & { can?: RunnerRow["can"] };
interface Factory {
  commit: string | null;
  factory: Pick<FactoryRow, "config_hash">;
  runners: Runner[];
}

async function factory(): Promise<Factory> {
  const f = await request("GET", "/factory") as Factory | null;
  if (typeof f?.factory?.config_hash !== "string" || !Array.isArray(f.runners)
    || f.runners.some((r) => typeof r?.enabled !== "boolean" || typeof r.name !== "string" || typeof r.id !== "number")) {
    throw new Stop("GET /factory did not say what config and runners it has");
  }
  return f;
}

const takesJobs = (r: Runner): boolean => r.enabled && (r.can ?? ["review"]).some((c) => c === "review" || c.startsWith("build:"));
const names = (runners: readonly Runner[]): string[] => runners.map((r) => `${r.name}(${r.version ?? "no version"})`);

// The runners whose last poll the server refused (a config or protocol mismatch): their version and time are recorded
// before the refusal, so only the open `config-mismatch` fault (server/runner-api.ts) says they lease nothing.
async function refused(): Promise<Set<string>> {
  const r = await request("GET", "/faults?open=1") as { faults: { class: string; subject: string }[] } | null;
  if (!Array.isArray(r?.faults)) throw new Stop("GET /faults did not give the open faults");
  return new Set(r.faults.filter((f) => f.class === "config-mismatch").map((f) => f.subject));
}

// On a database too new nothing runs, and the older Worker would refuse the halt: none is sent.
async function stillHalted(): Promise<RecoveryStatus> {
  let s = await status();
  if (!s.halted && !s.too_new) {
    await request("POST", "/factory/halt", { note: "rollback: the factory was resumed during rollback" });
    s = await status();
    if (!s.halted) throw new Stop("the factory did not stay halted; halt it yourself");
  }
  return s;
}

async function stranded(hash: string): Promise<void> {
  const result = await request("POST", "/factory/sql", {
    sql: "SELECT j.id, j.ticket_id, t.spec_hash FROM jobs j LEFT JOIN tickets t ON t.id = j.ticket_id WHERE j.state = 'queued' AND json_extract(j.inputs, '$.config_hash') != ? ORDER BY j.id",
    params: [hash],
  }) as { rows: { id: number; ticket_id: number; spec_hash: string | null }[] } | null;
  if (!Array.isArray(result?.rows)) throw new Stop("POST /factory/sql did not give the queued jobs");
  if (!result.rows.length) return;
  const jobs = result.rows.map((j) => `J${j.id}(T${j.ticket_id})`).join(", ");
  const tickets = new Map(result.rows.map((j) => [j.ticket_id, j.spec_hash]));
  throw new Stop([
    `jobs queued under the other config: ${jobs}; stop and approve each ticket again:`,
    ...Array.from(tickets, ([id, spec]) => `  scripts/factory stop ${id}\n  scripts/factory approve ${id} ${spec ?? "<spec_hash>"}`),
  ].join("\n"));
}

export async function goBack(point: Point, hands: Hands): Promise<void> {
  const commit = point.commit;
  if (commit === null || !COMMIT.test(commit)) throw new Stop("this point does not name the older commit; select another point with --point");
  const deployMs = time("DEPLOY_WAIT_S", 600);
  const runnerMs = time("ROLLOUT_RUNNER_WAIT_S", 600);
  const readMs = Math.min(60_000, deployMs);
  const before = await alive(time("ROLLBACK_DEAD_S", 60));
  if (before !== null) ready(point, before);
  const phrase = `${before === null ? "the Worker is dead, " : ""}go back to commit ${commit.slice(0, 7)}`;
  if (!await hands.confirm(phrase, before?.commit ?? null, commit)) {
    throw new Stop("confirmation did not match; nothing changed");
  }
  let live: RecoveryStatus | null = null;
  if (before === null) {
    const s = await recovery();
    if (typeof s !== "string" || !silent(s)) {
      throw new Stop(`the Worker answers again (${typeof s === "string" ? s : `commit ${s.commit ?? "unknown"}`}): nothing changed; run rollback again to read it`);
    }
  } else {
    live = await status();
    ready(point, live);
    if (live.commit !== before.commit) throw new Stop("the Worker changed during confirmation; check its commit before trying again");
  }

  try {
    // A dead Worker's commit is not known: the older one is deployed.
    if (live === null || live.commit !== commit) {
      await hands.deploy(commit);
      let last = "not yet seen";
      const arrived = await until(deployMs, async () => {
        const s = await recovery();
        last = typeof s === "string" ? s : s.commit ?? "unknown commit";
        return typeof s !== "string" && s.commit === commit ? s : null;
      });
      if (arrived === null) throw new Stop(`the Worker at ${commit} did not arrive (last answer: ${last}); check the Wrangler deployment`);
      live = arrived;
    }
    const migration = unchangedDatabase(point, live);
    if (migration.length) throw new Stop(migration.join("\n"));

    // Someone may have resumed it while it deployed, and a runner taken a job that an install would end.
    const halted = await reread(readMs, stillHalted);
    if (typeof halted === "string") throw new Stop(`the older Worker does not say whether the factory is halted: nothing was installed (${halted})`);
    ready(point, halted);
    const f = await reread(readMs, factory);
    if (typeof f === "string") throw new Stop(`${f}; no runner was installed`);
    const behind = f.runners.filter((r) => takesJobs(r) && r.version !== commit);
    // Someone may resume it during an install, which ends the job of its runner: it is looked at before each.
    if (behind.length) await hands.runners(commit, names(behind), async () => {
      const halted = await reread(readMs, stillHalted);
      if (typeof halted === "string") throw new Stop(`the older Worker does not say whether the factory is halted: no further runner was installed (${halted})`);
      ready(point, halted);
    });
    // A new observation is also safe on a retry: it cannot count a heartbeat from before this Worker.
    const since = live.now;
    let waiting = "unknown";
    const verified = await until(runnerMs, async () => {
      let current: Factory;
      try {
        current = await factory();
      } catch (err) {
        waiting = (err as Error).message;
        return null;
      }
      const missing = current.runners.filter((r) => takesJobs(r) &&
        (r.version !== commit || typeof r.last_seen_at !== "number" || r.last_seen_at <= since));
      waiting = names(missing).join(", ");
      if (current.commit !== commit || missing.length) return null;
      let mismatched: Runner[];
      try {
        const subjects = await refused();
        mismatched = current.runners.filter((r) => takesJobs(r) && subjects.has(`R${r.id}`));
      } catch (err) {
        waiting = (err as Error).message;
        return null;
      }
      waiting = mismatched.map((r) => `${r.name}(config mismatch: its runner.json names another config)`).join(", ");
      return mismatched.length ? null : current;
    });
    if (verified === null) throw new Stop(`timed out waiting for the Worker and fresh runner reports at ${commit} (${waiting || "Worker changed"}); check the Worker and the named runner services`);
    await stranded(verified.factory.config_hash);
  } catch (err) {
    try {
      await stillHalted();
    } catch (halt) {
      throw new Stop(`${(err as Error).message}\nCould not verify or restore the halt: ${(halt as Error).message}; check that the factory is halted yourself`);
    }
    throw err;
  }
  const last = await stillHalted();
  ready(point, last);
  if (last.commit !== commit) throw new Stop(`the Worker changed to ${last.commit ?? "unknown"}; check the Wrangler deployment`);
}

function run(command: string, args: readonly string[], cwd?: string): void {
  const child = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (child.status !== 0) throw new Stop(`${[command, ...args].join(" ")} failed (${child.error?.message ?? child.signal ?? `exit ${child.status}`}); fix that command`);
}

const INSTALL = "scripts/runner-service/install.sh";
function services(): string[][] {
  const dir = process.env.ROLLOUT_LAUNCHD_DIR || "/Library/LaunchDaemons";
  const devin = process.env.ROLLOUT_DEVIN_PLIST || "/Library/LaunchDaemons/com.agentboard2.devin.plist";
  const installed: string[][] = [];
  if (existsSync(join(dir, "com.agentboard2.runner.plist"))) installed.push([]);
  if (existsSync(devin)) installed.push(["--devin"]);
  if (existsSync(dir)) {
    for (const file of readdirSync(dir).sort()) {
      const named = /^com\.agentboard2\.runner-([a-z][a-z0-9-]{0,31})\.plist$/.exec(file);
      if (named && statSync(join(dir, file), { throwIfNoEntry: false })?.isFile()) installed.push(["--name", named[1]!]);
    }
  }
  return installed;
}

const quote = (s: string): string => /^[\w./-]+$/.test(s) ? s : "'" + s.replaceAll("'", "'\\''") + "'";

async function main(args: readonly string[]): Promise<void> {
  let file: string | undefined;
  let manual = !process.stdin.isTTY || !process.stdout.isTTY;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--install-by-hand") manual = true;
    else if (args[i] === "--point" && file === undefined && args[i + 1] && !args[i + 1]!.startsWith("--")) file = args[++i];
    else throw new Stop(`unknown or incomplete option ${args[i]}; usage: ${USAGE}`);
  }
  const saved = file === undefined ? points().at(-1) : { file, point: readPoint(file) };
  if (saved === undefined) throw new Stop(`no recovery point in ${pointsDir()}; select a saved point with --point`);
  const point = saved.point;
  if (typeof point === "string") throw new Stop(`${point}; select a valid recovery point with --point`);
  const commit = point.commit;
  if (commit !== null) {
    const find = spawnSync("git", ["cat-file", "-e", `${commit}^{commit}`], { stdio: "ignore" });
    if (find.status !== 0) throw new Stop(`commit ${commit} is not in this checkout; fetch it first`);
  }

  let root: string | undefined;
  let checkout: string | undefined;
  function worktree(older: string): string {
    if (checkout === undefined) {
      root = mkdtempSync(join(tmpdir(), "factory-rollback-"));
      const dir = join(root, "checkout");
      run("git", ["worktree", "add", "--detach", dir, older]);
      checkout = dir;
    }
    return checkout;
  }
  try {
    await goBack(point, {
      async confirm(phrase, current, older) {
        console.log(`Recovery point: ${saved.file}\nCurrent Worker: ${current ?? "unknown"}\nOlder commit: ${older}\nType "${phrase}" to confirm:`);
        const lines = createInterface({ input: process.stdin, terminal: false });
        try {
          for await (const line of lines) return line === phrase;
          return false;
        } finally {
          lines.close();
        }
      },
      async deploy(older) {
        run("npx", ["--yes", "wrangler@4.116.0", "deploy", "--var", `BUILD_COMMIT:${older}`], worktree(older));
      },
      async runners(older, behind, idle) {
        const commands = services().map((flags) => ["sudo", INSTALL, ...flags]);
        if (!manual && commands.length) {
          // The password first, so that no install waits for it after the factory was looked at.
          run("sudo", ["-v"]);
          for (const [, ...args] of commands) {
            await idle();
            run("sudo", args, worktree(older));
          }
          return;
        }
        console.log([
          `Runners behind: ${behind.join(", ")}. ${commands.length ? "" : "No runner service is installed on this host. "}From a checkout of this repository on the runner Mac, run:`,
          '( from=$PWD; dir=$(mktemp -d) &&',
          `  git worktree add --detach "$dir/checkout" ${older} &&`,
          `  trap 'git -C "$from" worktree remove "$dir/checkout" && rmdir "$dir"' EXIT &&`,
          '  cd "$dir/checkout" &&',
          (commands.length ? commands : [["sudo", INSTALL, "[--devin | --name N]"]]).map((c) => `  ${c.join(" ")}`).join(" &&\n"),
          ')',
          "On other runner Macs, use the same older commit and include the install commands for the services there: none where com.agentboard2.runner.plist is installed, --devin where com.agentboard2.devin.plist is, --name N where com.agentboard2.runner-N.plist is.",
        ].join("\n"));
      },
    });
  } finally {
    // A checkout left behind must not hide why the rollback stopped, or that it is complete.
    if (checkout !== undefined && spawnSync("git", ["worktree", "remove", "--force", checkout], { stdio: "inherit" }).status !== 0) {
      console.error(`deploy.sh: the temporary checkout is still there: git worktree remove --force ${quote(checkout)}`);
      root = undefined;
    }
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
  }
  console.log(`Rollback complete: ${commit}; the factory is halted. Leave it halted until ready to resume.`);
}

function started(): boolean {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (started()) {
  const args = process.argv.slice(2);
  try {
    await main(args);
  } catch (err) {
    console.error(`deploy.sh: rollback stopped: ${(err as Error).message}\nAfter addressing this, run ${["scripts/deploy/deploy.sh", "rollback", ...args].map(quote).join(" ")} again.`);
    process.exitCode = 1;
  }
}
