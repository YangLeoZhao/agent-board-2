#!/usr/bin/env node
// A scripted stand-in for Claude Code with the same interface: the command
// template's flags, then `--` and the prompt. The prompt is a JSON script that
// says what to do; the output is stream-json ending in a `result` line. It
// uses no model and no network.

import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, fstatSync, mkdirSync, readdirSync, readFileSync, statSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

interface Script {
  write?: Record<string, string>; // files in the tree
  write_pad?: Record<string, number>; // write files filled with this many bytes
  remove?: string[];
  job?: Record<string, string>; // files in the job directory, `../job`
  job_pad?: number; // spaces appended to each of those, past what an argument can hold
  chmod?: Record<string, number>;
  links?: Record<string, string>; // symlinks, path to target
  plant?: string; // plant a hook and config in the tree's .git that create this file
  list?: boolean; // the result text lists the tree, the job files and the environment
  // The result text is the agent's arguments; its environment, directory, HOME's
  // entries and whether stdin is /dev/null; or its job files' contents.
  show?: "argv" | "env" | "job";
  dump_job?: { name: string; to: string }; // copy `../job/<name>` to `<to>`
  keep_deleted_conflicts?: boolean; // read `conflicts` in `../job/context.json` and remove every `deleted by us` path
  pidfile?: string;
  child?: string; // start a process in the background, in the agent's group, that ignores SIGTERM, and write its pid here
  sleep_ms?: number;
  wait_for?: string; // wait until this file exists
  exit?: number;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  no_result?: boolean;
  type?: string; // the result line's `type`
  usage?: object;
  num_turns?: number;
  lines?: string[]; // extra stdout lines printed before the result line
  // Emit a large stdout stream: `before` bytes, then `cut_line`, then `\n`,
  // then `after_bytes` of filler lines (`x...\n`), so a test can place a line
  // right across the STDOUT_KEEP cut boundary.
  stdout_cut?: { cut_line: string; after_bytes: number };
  after?: string; // a line printed after the result line
  hold_stdout_ms?: number; // spawn a background child holding stdout open after the result line
}

const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
if (sep < 0 || sep !== argv.length - 2) {
  console.error("fake-agent: expected `-- <prompt>` at the end");
  process.exit(2);
}
const script = JSON.parse(argv[sep + 1]!) as Script;
const job = join(process.cwd(), "..", "job");

if (script.pidfile !== undefined) writeFileSync(script.pidfile, String(process.pid));
for (const [path, text] of Object.entries(script.write ?? {})) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
for (const [path, bytes] of Object.entries(script.write_pad ?? {})) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.alloc(bytes, "a"));
}
for (const path of script.remove ?? []) rmSync(path, { recursive: true });
for (const [name, text] of Object.entries(script.job ?? {})) {
  writeFileSync(join(job, name), text);
  if (script.job_pad !== undefined) appendFileSync(join(job, name), " ".repeat(script.job_pad));
}
for (const [path, mode] of Object.entries(script.chmod ?? {})) chmodSync(path, mode);
for (const [path, target] of Object.entries(script.links ?? {})) symlinkSync(target, path);
if (script.plant !== undefined) plant(script.plant);
if (script.child !== undefined) {
  const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 60_000)"], { stdio: "ignore" });
  writeFileSync(script.child, String(child.pid));
  child.unref();
}
if (script.sleep_ms !== undefined) await new Promise((r) => setTimeout(r, script.sleep_ms));
while (script.wait_for !== undefined && !existsSync(script.wait_for)) await new Promise((r) => setTimeout(r, 10));

if (script.keep_deleted_conflicts === true) {
  const ctx = JSON.parse(readFileSync(join(job, "context.json"), "utf8")) as { conflicts?: { path: string; kind: string }[] };
  for (const c of ctx.conflicts ?? []) {
    if (c.kind === "deleted by us" && existsSync(c.path)) rmSync(c.path, { recursive: true });
  }
}
if (script.dump_job !== undefined) {
  writeFileSync(script.dump_job.to, readFileSync(join(job, script.dump_job.name), "utf8"));
}
let result = script.result ?? "done";
if (script.list === true) {
  result = JSON.stringify({ tree: walk("."), job: walk(job), env: Object.keys(process.env).sort() });
}
if (script.show === "argv") result = JSON.stringify(argv);
if (script.show === "env") {
  const home = process.env["HOME"]!;
  result = JSON.stringify({
    env: process.env, cwd: process.cwd(), home: existsSync(home) ? readdirSync(home) : null,
    stdin_null: fstatSync(0).rdev === statSync("/dev/null").rdev && fstatSync(0).isCharacterDevice(),
  });
}
if (script.show === "job") result = JSON.stringify(Object.fromEntries(walk(job).map((f) => [f, readFileSync(join(job, f), "utf8")])));
console.log(JSON.stringify({ type: "system", subtype: "init" }));
if (script.stdout_cut !== undefined) {
  const write = (s: string) => new Promise<void>((resolve) => {
    if (process.stdout.write(s)) resolve();
    else process.stdout.once("drain", resolve);
  });
  await write(`${script.stdout_cut.cut_line}\n`);
  const chunk = "p".repeat(65_536);
  let rem = Math.max(0, script.stdout_cut.after_bytes - 1);
  while (rem > 0) {
    const n = Math.min(rem, chunk.length);
    await write(n === chunk.length ? chunk : "p".repeat(n));
    rem -= n;
  }
  await write("\n");
}
for (const line of script.lines ?? []) console.log(line);
if (script.no_result !== true) {
  console.log(JSON.stringify({
    type: script.type ?? "result", subtype: script.subtype ?? "success", is_error: script.is_error ?? false, result, num_turns: script.num_turns ?? 3,
    usage: script.usage ?? { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 },
  }));
}
if (script.after !== undefined) console.log(script.after);
if (script.hold_stdout_ms !== undefined) {
  const holder = spawn(process.execPath, ["-e", `setTimeout(() => {}, ${Math.max(0, Math.floor(script.hold_stdout_ms))})`], {
    stdio: ["ignore", "inherit", "ignore"],
  });
  holder.unref();
}
if (script.stdout_cut !== undefined) {
  await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
}
process.exit(script.exit ?? 0);

// Every way git could run something: hooks, an fsmonitor, a clean filter
// named by a committed .gitattributes, and an identity of its own.
function plant(marker: string): void {
  const run = `#!/bin/sh\necho "$0" >> '${marker}'\n`;
  for (const hook of ["pre-commit", "commit-msg", "post-commit", "pre-push", "reference-transaction", "post-checkout"]) {
    writeFileSync(join(".git", "hooks", hook), run);
    chmodSync(join(".git", "hooks", hook), 0o755);
  }
  writeFileSync(join(".git", "planted.sh"), run);
  chmodSync(join(".git", "planted.sh"), 0o755);
  const sh = join(process.cwd(), ".git", "planted.sh");
  writeFileSync(join(".git", "config"),
    `[core]\n\tfsmonitor = ${sh}\n\thooksPath = .git/hooks\n[filter "planted"]\n\tclean = ${sh}\n\tsmudge = ${sh}\n[user]\n\tname = Planted\n\temail = planted@sandbox.invalid\n`,
    { flag: "a" });
  writeFileSync(".gitattributes", "* filter=planted\n");
}

function walk(dir: string, rel = ""): string[] {
  return readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((e) => {
    const r = rel === "" ? e.name : `${rel}/${e.name}`;
    if (r === ".git") return [];
    return e.isDirectory() ? [`${r}/`, ...walk(dir, r)] : [r];
  });
}
