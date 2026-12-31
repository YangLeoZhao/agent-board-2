import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { tempDir } from "../core/test/temp.ts";

// Runs the real scripts/limit.ts (T434) on sh, which writes its process id and its child's, waits for the
// child and, when it ends by itself, says so: no case depends on the machine's speed, for what must end in
// time gets 100000 seconds and what must be stopped would go on for two minutes.

const LIMIT = resolve(new URL(".", import.meta.url).pathname, "limit.ts");

/** sh's script: `trap` first, then `child` in the background, both ids written, a wait, and `ended`. */
function script(dir: string, child = "sleep 120", trap = ""): string {
  return [
    trap,
    `${child} >/dev/null 2>&1 &`,
    `c=$!`,
    `echo $c > '${dir}/child.tmp' && mv '${dir}/child.tmp' '${dir}/child'`,
    `echo $$ > '${dir}/pid.tmp' && mv '${dir}/pid.tmp' '${dir}/pid'`,
    `wait $c`,
    `echo ended > '${dir}/ended'`,
  ].join("\n");
}

function alive(pid: number): boolean {
  const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
  return stat !== "" && !stat.startsWith("Z");
}

async function expectGone(pid: number, what: string): Promise<void> {
  await vi.waitFor(() => {
    if (alive(pid)) throw new Error(`${what} ${pid} is still running`);
  }, { timeout: 30_000, interval: 100 });
}

type Ended = { code: number | null; signal: NodeJS.Signals | null; ms: number };

/** The helper on sh's script, in the background; `ids` once sh has written both. */
function start(seconds: string, dir: string, text: string) {
  const began = Date.now();
  const child = spawn(process.execPath, [LIMIT, seconds, "sh", "-c", text], { stdio: "ignore" });
  const ended = new Promise<Ended>((done) => child.on("exit", (code, signal) => done({ code, signal, ms: Date.now() - began })));
  const read = (name: string) => {
    const file = join(dir, name);
    return existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
  };
  onTestFinished(() => {
    for (const pid of [child.pid ?? 0, read("pid"), read("child")]) {
      if (pid > 0) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    }
  });
  const ids = async () => {
    await vi.waitFor(() => {
      if (read("pid") <= 0 || read("child") <= 0) throw new Error("sh has not written both ids");
    }, { timeout: 30_000, interval: 50 });
    return { pid: read("pid"), child: read("child") };
  };
  return { helper: child, ended, ids };
}

function runSync(...args: string[]) {
  const r = spawnSync(process.execPath, [LIMIT, ...args], { encoding: "utf8" });
  return { status: r.status, stderr: r.stderr };
}

describe("scripts/limit.ts", () => {
  test.each<[string, string[], number]>([
    ["its own exit code", ["sh", "-c", "exit 3"], 3],
    ["0", ["sh", "-c", "exit 0"], 0],
    ["its own 124 as 1", ["sh", "-c", "exit 124"], 1],
    ["128 + 9 when SIGKILL ends it", ["sh", "-c", "kill -KILL $$"], 137],
    ["127 when it cannot start", ["./no-such-command"], 127],
  ])("a command that ends in time: %s", (_, command, status) => {
    const r = runSync("100000", ...command);
    expect(r.status, r.stderr).toBe(status);
    if (status === 127) expect(r.stderr.trim().split("\n")).toHaveLength(1);
  });

  test.each<[string, string[]]>([
    ["0 seconds", ["0", "true"]],
    ["1.5 seconds", ["1.5", "true"]],
    ["seven digits", ["1000000", "true"]],
    ["no command", ["5"]],
    ["nothing", []],
  ])("%s: the usage, exit code 125", (_, args) => {
    const r = runSync(...args);
    expect(r.status).toBe(125);
    expect(r.stderr).toContain("usage:");
  });

  test("not ended in time: exit code 124, the command and its child gone, not ended by itself", async () => {
    const dir = tempDir("limit-");
    const run = start("1", dir, script(dir));
    const { pid, child } = await run.ids();
    expect(await run.ended).toMatchObject({ code: 124, signal: null });
    await expectGone(pid, "sh");
    await expectGone(child, "its child");
    expect(existsSync(join(dir, "ended"))).toBe(false);
  });

  test("a command that cleans up on SIGTERM has, when stopped", async () => {
    const dir = tempDir("limit-");
    const run = start("2", dir, script(dir, "sleep 120", `trap 'echo clean > "${dir}/cleaned"; exit 0' TERM`));
    const { pid } = await run.ids();
    expect(await run.ended).toMatchObject({ code: 124, signal: null });
    await expectGone(pid, "sh");
    expect(readFileSync(join(dir, "cleaned"), "utf8")).toBe("clean\n");
  });

  test("a child that ignores SIGTERM is gone once the command has ended", async () => {
    const dir = tempDir("limit-");
    const run = start("1", dir, script(dir, `sh -c 'trap "" TERM; exec sleep 120'`));
    const { pid, child } = await run.ids();
    const ended = await run.ended;
    expect(ended).toMatchObject({ code: 124, signal: null });
    await expectGone(pid, "sh");
    await expectGone(child, "its child");
  });

  test("a command that ignores SIGTERM ends 10 seconds later, by SIGKILL", async () => {
    const dir = tempDir("limit-");
    const run = start("1", dir, script(dir, "sleep 120", `trap '' TERM`));
    const { pid, child } = await run.ids();
    const ended = await run.ended;
    expect(ended).toMatchObject({ code: 124, signal: null });
    expect(ended.ms).toBeGreaterThanOrEqual(11_000);
    await expectGone(pid, "sh");
    await expectGone(child, "its child");
    expect(existsSync(join(dir, "ended"))).toBe(false);
  });

  test.each<NodeJS.Signals>(["SIGHUP", "SIGINT", "SIGTERM"])("%s to the helper: it ends by it, the command and its child gone", async (signal) => {
    const dir = tempDir("limit-");
    const run = start("100000", dir, script(dir));
    const { pid, child } = await run.ids();
    run.helper.kill(signal);
    expect(await run.ended).toMatchObject({ code: null, signal });
    await expectGone(pid, "sh");
    await expectGone(child, "its child");
    expect(existsSync(join(dir, "ended"))).toBe(false);
  });
});
