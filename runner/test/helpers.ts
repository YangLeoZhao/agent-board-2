// Shared helpers for runner/runner*.test.ts (split across three files so CI shards and
// local workers run them side by side, #248).
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { parseConfig } from "../../core/config.ts";
import type { Config, LeaseGrant } from "../../core/types.ts";
import { AUTHOR } from "../git.ts";
import type { JobDeps } from "../job.ts";
import { LocalSandboxes, type ExecResult, type Sandbox, type Sandboxes } from "../sandbox.ts";
import { git, REPO, type World } from "./world.ts";

// A Lima job spends most of its time booting the machine (~24s on
// Leo's Mac, measured by lima-check); the local sandbox starts at
// once. Whole-job time bounds allow for the boot when the suite runs
// against Lima. What the bounds assert is unchanged: the wall clock
// kills the session, a lost lease kills the sandbox within one
// heartbeat of the reply, the report is retried until answered.
export const LIMA = process.env.RUNNER_SANDBOX === "lima";
export const BOOT = LIMA ? 40_000 : 0;
// A test about the local sandbox's own processes, directories or environment
// runs with it whichever sandbox the suite is given: under Lima those live in
// the guest, and lima.test.ts and scripts/lima-check assert them there. Its
// name ends in LOCAL_MARK, which CI selects to run it with RUNNER_SANDBOX=lima.
export const LOCAL_MARK = "[local]";

export function forcesLocal(): void {
  const name = expect.getState().currentTestName ?? "";
  if (!name.endsWith(LOCAL_MARK)) throw new Error(`forces the local sandbox, so its name must end in ${LOCAL_MARK}: ${name}`);
}

export function runLocal(w: World, opts: Omit<NonNullable<Parameters<World["run"]>[0]>, "env"> = {}): Promise<number> {
  forcesLocal();
  return w.run({ ...opts, env: { RUNNER_UNSAFE_LOCAL: "1" } });
}

export const T = 30_000 + BOOT;
export const BRANCH = "factory/T12-1";

// Author, committer, parents and the whole message of a pushed commit.
export function commitOf(w: World, sha: string) {
  const [author, committer, parents, message] = git(w.origin, "log", "-1", "--format=%an <%ae>%x00%cn <%ce>%x00%P%x00%B", sha).split("\0");
  return { author, committer, parents: parents!.split(" "), message };
}

export const FACTORY = `${AUTHOR.name} <${AUTHOR.email}>`;
export const MESSAGE = "T12: Add a feature\n\nTicket: T12\nJob: J40";

export const show = (w: World, sha: string, path: string) => git(w.origin, "show", `${sha}:${path}`);

export const basic = (token: string) => `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
// The Authorization header of every request to the git server whose URL names `service`.
export const gitAuth = (w: World, service: string) => w.gitHttp.requests.filter((r) => r.url.includes(service)).map((r) => r.auth);

// No process of the job and no file of it is left: only the empty sandboxes directory.
export async function nothingLeft(w: World, ...pidfiles: string[]) {
  for (const f of pidfiles) expect(await dies(Number(readFileSync(f, "utf8"))), f).toBe(true);
  expect(readdirSync(w.work)).toEqual(["sandboxes"]);
  expect(readdirSync(join(w.work, "sandboxes"))).toEqual([]);
}

// The local sandboxes and the config they run, together: the config is read
// only once it names the host's agent. Under RUNNER_SANDBOX=lima, a test that
// read it itself before this would hand the host the image's agent path.
export interface Local { sandboxes: Sandboxes; config: Config }
export function local(w: World): Local {
  forcesLocal();
  w.useLocalAgent();
  const parsed = parseConfig(JSON.parse(readFileSync(join(w.factory, "factory.config.json"), "utf8")));
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  return { sandboxes: new LocalSandboxes(join(w.work, "sandboxes"), { RUNNER_UNSAFE_LOCAL: "1" }), config: parsed.config };
}

// runJob's dependencies as main would give them, for a test that runs a job alone.
export function jobDeps(w: World, grant: LeaseGrant, { sandboxes, config }: Local, signal: AbortSignal): JobDeps {
  return {
    grant, config, modelToken: "model-token-for-tests", promptRoot: w.factory, sandboxes, signal,
    workDir: join(w.work, "job"), gitUrl: `${w.gitHttp.url}/${REPO}.git`, githubToken: () => w.githubToken,
    pulls: { findOrOpen: () => Promise.reject(new Error("this job opens no PR")) },
  };
}

export interface Watch {
  created?: () => void; // after each sandbox is made
  exec?: (argv: readonly string[], sandbox: number) => ExecResult | undefined; // sees each command first, with the index of the sandbox it runs in (0 for the first made), and may answer in its place
  ran?: string[][]; // the commands the sandbox itself ran
  copiedOut?: (to: string) => void; // after each copy out of the sandbox
  ignoreKeep?: boolean; // the sandbox copies everything out, whatever it is asked to keep
  destroyed?: (sandbox: number) => void; // on each destroy(), with the sandbox's index
}

export function watched({ sandboxes: inner, config }: Local, watch: Watch): Local {
  let made = 0;
  const sandboxes: Sandboxes = {
    async create(): Promise<Sandbox> {
      const s = await inner.create();
      const index = made++;
      watch.created?.();
      return {
        work: s.work, job: s.job, path: s.path, home: s.home,
        copyIn: (from, to, keep) => s.copyIn(from, to, keep),
        copyOut: (from, to, keep, max) => s.copyOut(from, to, watch.ignoreKeep === true ? () => true : keep, max).then(() => watch.copiedOut?.(to)),
        exec: (argv, opts) => Promise.resolve(watch.exec?.(argv, index) ?? s.exec(argv, opts).then((r) => (watch.ran?.push([...argv]), r))),
        destroy: () => (watch.destroyed?.(index), s.destroy()),
      };
    },
  };
  return { sandboxes, config };
}

export async function waitFor(done: () => boolean): Promise<void> {
  while (!done()) await new Promise((r) => setTimeout(r, 10));
}

// Whether `pid` is gone, or a zombie: an orphan's parent may not reap it.
// The kill is sent before the job ends; dying takes the kernel a moment.
export async function dies(pid: number): Promise<boolean> {
  for (let i = 0; i < 500; i++) {
    let stat = "";
    try {
      stat = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim();
    } catch {
      // ps exits 1 when there is no such process
    }
    if (stat === "" || stat.startsWith("Z")) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}
