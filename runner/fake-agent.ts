#!/usr/bin/env node
// A scripted stand-in for Claude Code with the same interface: the command
// template's flags, then `--` and the prompt. The prompt is a JSON script that
// says what to do; the output is stream-json ending in a `result` line. It
// uses no model and no network.

import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

interface Script {
  write?: Record<string, string>; // files in the tree
  remove?: string[];
  job?: Record<string, string>; // files in the job directory, `../job`
  links?: Record<string, string>; // symlinks, path to target
  plant?: string; // plant a hook and config in the tree's .git that create this file
  list?: boolean; // the result text lists the tree, the job files and the environment
  dump_job?: { name: string; to: string }; // copy `../job/<name>` to `<to>`
  pidfile?: string;
  sleep_ms?: number;
  exit?: number;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  no_result?: boolean;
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
for (const path of script.remove ?? []) rmSync(path, { recursive: true });
for (const [name, text] of Object.entries(script.job ?? {})) writeFileSync(join(job, name), text);
for (const [path, target] of Object.entries(script.links ?? {})) symlinkSync(target, path);
if (script.plant !== undefined) plant(script.plant);
if (script.sleep_ms !== undefined) await new Promise((r) => setTimeout(r, script.sleep_ms));

if (script.dump_job !== undefined) {
  writeFileSync(script.dump_job.to, readFileSync(join(job, script.dump_job.name), "utf8"));
}
let result = script.result ?? "done";
if (script.list === true) {
  result = JSON.stringify({ tree: walk("."), job: walk(job), env: Object.keys(process.env).sort() });
}
console.log(JSON.stringify({ type: "system", subtype: "init" }));
if (script.no_result !== true) {
  console.log(JSON.stringify({
    type: "result", subtype: script.subtype ?? "success", is_error: script.is_error ?? false, result, num_turns: 3,
    usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 },
  }));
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
