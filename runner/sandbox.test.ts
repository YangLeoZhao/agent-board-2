// copyTree against a tree that is changed under it: a destination that is a
// link or already holds a file, a FIFO, and a source swapped for a link
// between the look and the open. Then LocalSandbox's exec.

import { execFileSync } from "node:child_process";
import { constants as C, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import type * as Fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { HOUR_MS } from "../core/test/load.ts";
import { copyTree, LocalSandboxes, STDOUT_KEEP } from "./sandbox.ts";

// Runs after copyTree has looked at a path and before it opens it.
const afterLstat = new Map<string, () => void>();
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof Fs>();
  return {
    ...real,
    lstat: async (p: string) => {
      const st = await real.lstat(p);
      afterLstat.get(p)?.();
      return st;
    },
  };
});

const all = () => true;

function tree() {
  const dir = mkdtempSync(join(tmpdir(), "copy-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const src = join(dir, "src");
  const dst = join(dir, "dst");
  const outside = join(dir, "outside");
  for (const d of [src, dst, outside]) mkdirSync(d);
  writeFileSync(join(outside, "secret"), "outside\n");
  return { dir, src, dst, outside };
}

test("never merges into a destination directory that is a link", async () => {
  const { src, dst, outside } = tree();
  mkdirSync(join(src, "sub"));
  writeFileSync(join(src, "sub", "planted"), "x");
  symlinkSync(outside, join(dst, "sub"));
  await expect(copyTree(src, dst, all)).rejects.toThrow(/EEXIST/);
  expect(existsSync(join(outside, "planted"))).toBe(false);
});

test("never writes into a file the destination already holds, nor through a link there", async () => {
  const { src, dst, outside } = tree();
  writeFileSync(join(src, "a"), "from the sandbox\n");
  writeFileSync(join(dst, "a"), "already here\n");
  await expect(copyTree(src, dst, all)).rejects.toThrow(/EEXIST/);
  expect(readFileSync(join(dst, "a"), "utf8")).toBe("already here\n");
  unlinkSync(join(dst, "a"));
  symlinkSync(join(outside, "secret"), join(dst, "a"));
  await expect(copyTree(src, dst, all)).rejects.toThrow(/EEXIST/);
  expect(readFileSync(join(outside, "secret"), "utf8")).toBe("outside\n");
});

test("never reads through a source file swapped for a link after it was looked at", async () => {
  const { src, dst, outside } = tree();
  const a = join(src, "a");
  writeFileSync(a, "a file when looked at\n");
  afterLstat.set(a, () => {
    unlinkSync(a);
    symlinkSync(join(outside, "secret"), a);
  });
  onTestFinished(() => void afterLstat.clear());
  await expect(copyTree(src, dst, all)).rejects.toThrow(/ELOOP/);
  expect(existsSync(join(dst, "a"))).toBe(false);
});

test("skips a FIFO instead of waiting on it", async () => {
  const { src, dst } = tree();
  const fifo = join(src, "fifo");
  execFileSync("mkfifo", [fifo]);
  // If the copy opens the FIFO, it waits for a writer: give it one, and fail.
  const writer = setTimeout(() => closeSync(openSync(fifo, C.O_WRONLY | C.O_NONBLOCK)), 2_000);
  await copyTree(src, dst, all).finally(() => clearTimeout(writer));
  expect(existsSync(join(dst, "fifo"))).toBe(false);
});

async function sandbox() {
  const { dir } = tree();
  const s = await new LocalSandboxes(join(dir, "sandboxes"), { RUNNER_UNSAFE_LOCAL: "1" }).create();
  onTestFinished(() => s.destroy());
  return s;
}

test("exec keeps the last STDOUT_KEEP bytes of output and drops a cut first line", async () => {
  const s = await sandbox();
  const tail = `${"y".repeat(STDOUT_KEEP - 20)}end`;
  const r = await s.exec([process.execPath, "-e", `process.stdout.write("x".repeat(100) + "\\n" + "${"y".repeat(100)}".repeat(${Math.floor((STDOUT_KEEP - 20) / 100)}) + "y".repeat(${(STDOUT_KEEP - 20) % 100}) + "end")`], { cwd: s.work, env: {}, timeoutMs: 60_000 });
  expect(r).toMatchObject({ code: 0, timedOut: false });
  expect(r.stdout.length).toBeLessThanOrEqual(STDOUT_KEEP);
  expect(r.stdout).toBe(tail);
  expect(r.stdout.endsWith("yend")).toBe(true);
});

test("exec says when the wall clock ended a command", async () => {
  const s = await sandbox();
  expect(await s.exec(["sleep", String(HOUR_MS / 1000)], { cwd: s.work, env: { PATH: s.path }, timeoutMs: 100 })).toMatchObject({ code: null, timedOut: true });
});

test("exec starts nothing and no copy runs once a destroy has begun, so nothing outlives its kill", async () => {
  const s = await sandbox();
  const { src, dst } = tree();
  writeFileSync(join(src, "a"), "a");
  const destroyed = s.destroy();
  await expect(s.exec(["sleep", String(HOUR_MS / 1000)], { cwd: s.work, env: { PATH: s.path }, timeoutMs: HOUR_MS })).rejects.toThrow(/sandbox destroyed/);
  await expect(s.copyIn(src, s.work, all)).rejects.toThrow(/sandbox destroyed/);
  await expect(s.copyOut(src, dst, all)).rejects.toThrow(/sandbox destroyed/);
  expect(existsSync(join(dst, "a"))).toBe(false);
  await destroyed;
});

test.each(["a directory", "a file", "nothing"])("a copy whose root is a link to %s is refused, and makes nothing", async (to) => {
  const s = await sandbox();
  const { dir, dst, outside } = tree();
  const from = join(dir, "from");
  symlinkSync({ "a directory": outside, "a file": join(outside, "secret"), nothing: join(dir, "nothing") }[to]!, from);
  const made = join(dst, "made");
  for (const copy of [() => s.copyOut(from, made, all), () => copyTree(from, made, all)]) {
    await expect(copy()).rejects.toMatchObject({ code: "ENOTDIR" });
    expect(() => lstatSync(made)).toThrow(/ENOENT/);
  }
});

test.each(["/", "//", "/.", "/.."])("a copy whose root is a link with %s after it is refused, and makes nothing", async (tail) => {
  const s = await sandbox();
  const { dir, dst, outside } = tree();
  const from = join(dir, "from");
  symlinkSync(outside, from);
  const made = join(dst, "made");
  for (const copy of [() => s.copyOut(`${from}${tail}`, made, all), () => copyTree(`${from}${tail}`, made, all)]) {
    await expect(copy()).rejects.toThrow("copy: the root ends in a slash");
    expect(() => lstatSync(made)).toThrow(/ENOENT/);
  }
});

test("a link inside a copied tree is copied as a link", async () => {
  const { src, dst, outside } = tree();
  symlinkSync(outside, join(src, "link"));
  await copyTree(src, join(dst, "made"), all);
  expect(readlinkSync(join(dst, "made", "link"))).toBe(outside);
});

// The group id of a command that has ended may belong to another process by now.
test("a command's group is killed once when it ends, for what it left running, and never again", async () => {
  const s = await sandbox();
  const kill = vi.spyOn(process, "kill");
  onTestFinished(() => kill.mockRestore());
  const pids: number[] = [];
  const pidfile = join(s.job, "pid");
  await s.exec(["sh", "-c", `echo $$ > ${pidfile}`], { cwd: s.work, env: { PATH: s.path }, timeoutMs: 100 });
  pids.push(Number(readFileSync(pidfile, "utf8")));
  await new Promise((r) => setTimeout(r, 300)); // past its timeout
  await s.destroy();
  expect(kill.mock.calls.filter(([p]) => p === -pids[0]!)).toEqual([[-pids[0]!, "SIGKILL"]]);
});
