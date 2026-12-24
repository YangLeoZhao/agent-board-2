#!/usr/bin/env node
// The scripted agent of the local e2e runs, in place of `claude` (same command line: the
// template's flags, then `--` and the prompt). It reads what to do from the ticket, in
// `../job/ticket.md`, from a fenced block tagged `e2e`:
//
//   {"build": [<attempt 1>, <attempt 2>, ...], "review": ["changes", "approve", ...], "changes_on": line}
//
// A build attempt is {"write": {path: text}, "remove": [path], "ci": rule or null, "until_ms": t};
// "ci" sets (null: removes) the ticket's CI rule, `.e2e/ci/T<id>` (fake-github.ts). The last one
// repeats. The attempt number travels in the tree, in `.e2e/attempts/<key>` (the plan's
// `key`, one per ticket), so a rework sees the one before and another ticket does not.
// A review answers for the attempt at the head it reviews, or "changes" while the diff adds the
// line `changes_on` (a head a person pushed: the attempt has not moved); "changes" carries one
// finding on the first line the diff adds. With no ticket (the account probe) it only answers.
// Given a doctor's proposal to check (`../job/proposal.md`, runner/check.ts) it answers as the plan in the proposal says for
// the stack's first and second runner, {"check": ["yes" | "no" | "silent", ...]}: yes to all four questions, one no, or
// no form at all. It fails if the sandbox holds anything but that check's three files.
// It ends with status 1 once its tree is gone (#384): the stack deletes it under an agent it killed
// only the runner of, and node's recursive mkdir of a nested relative path there never returns.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

interface Build {
  write?: Record<string, string>;
  remove?: string[];
  ci?: string | null;
  until_ms?: number; // a long build: it ends no earlier than this time (epoch ms), for a scenario that acts while it runs
}
interface Plan {
  key?: string;
  build?: Build[];
  review?: ("approve" | "changes")[];
  changes_on?: string;
  check?: ("yes" | "no" | "silent")[];
}

const root = process.cwd();
const job = join(root, "..", "job");
// By the absolute path: it always has an existing ancestor, so the call returns even with the tree gone.
const mkdirIn = (dir: string) => mkdirSync(join(root, dir), { recursive: true });
const done = (result: string) => {
  console.log(JSON.stringify({ type: "system", subtype: "init" }));
  console.log(JSON.stringify({
    type: "result", subtype: "success", is_error: false, result, num_turns: 1,
    usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  }));
};

if (existsSync(join(job, "proposal.md"))) {
  if (readdirSync(root).length > 0 || readdirSync(job).sort().join(" ") !== "failure.json parent.md proposal.md") process.exit(1);
  const says = /```e2e\n([\s\S]*?)```/.exec(readFileSync(join(job, "proposal.md"), "utf8"))?.[1];
  const check = (says === undefined ? {} : JSON.parse(says) as Plan).check?.[root.includes("/work-2/") ? 1 : 0] ?? "yes";
  if (check !== "silent") {
    writeFileSync(join(job, "check.json"), JSON.stringify({ addresses_failure: true, within_ask: true, weakens_nothing: check === "yes", small_enough: true, note: `The scripted check says ${check}.` }));
  }
  done(`check: ${check}`);
  process.exit(0);
}

const ticketFile = join(job, "ticket.md");
if (!existsSync(ticketFile)) {
  done("ok");
  process.exit(0);
}
const block = /```e2e\n([\s\S]*?)```/.exec(readFileSync(ticketFile, "utf8"));
const plan: Plan = block === null ? {} : JSON.parse(block[1]!);
const counter = `.e2e/attempts/${(plan.key ?? "none").replace(/[^\w-]/g, "")}`;
const attempt = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0;
const pick = <T>(list: readonly T[] | undefined, i: number): T | undefined => (list === undefined || list.length === 0 ? undefined : list[Math.min(i, list.length - 1)]);

if (existsSync(join(job, "diff.patch"))) {
  const diff = readFileSync(join(job, "diff.patch"), "utf8");
  const verdict = plan.changes_on !== undefined && diff.split("\n").includes(`+${plan.changes_on}`) ? "changes" : (pick(plan.review, attempt - 1) ?? "approve");
  const findings: { path: string; line: number; text: string }[] = [];
  if (verdict === "changes") {
    let path = "";
    let line = 0;
    for (const l of diff.split("\n")) {
      const file = /^\+\+\+ b\/(.+)$/.exec(l);
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l);
      if (file) path = file[1]!;
      else if (hunk) line = Number(hunk[1]) - 1;
      else if (l.startsWith("+") && path !== "" && !path.startsWith(".e2e/")) {
        findings.push({ path, line: line + 1, text: `Attempt ${attempt}: the scripted review asks for changes.` });
        break;
      } else if (!l.startsWith("-")) line++;
    }
  }
  writeFileSync(join(job, "review.json"), JSON.stringify({ verdict, findings }));
  done(`review: ${verdict}`);
} else {
  const step = pick(plan.build, attempt) ?? { write: { [`e2e/change-${attempt + 1}.txt`]: `attempt ${attempt + 1}\n` } };
  for (const [path, text] of Object.entries(step.write ?? {})) {
    mkdirIn(dirname(path));
    writeFileSync(path, text);
  }
  for (const path of step.remove ?? []) rmSync(path, { force: true, recursive: true });
  if (step.ci !== undefined) {
    const rule = `.e2e/ci/T${/^# T(\d+):/.exec(readFileSync(ticketFile, "utf8"))![1]}`;
    if (step.ci === null) rmSync(rule, { force: true });
    else {
      mkdirIn(".e2e/ci");
      writeFileSync(rule, `${step.ci}\n`);
    }
  }
  if (step.until_ms !== undefined) {
    // A killed or cancelled first attempt never commits `.e2e/attempts/<key>`, so the retry
    // still sees attempt 0; record the hold once in work_dir so the retry does not sleep again.
    const held = join(root, "..", "..", ".e2e-held", (plan.key ?? "none").replace(/[^\w-]/g, ""));
    if (!existsSync(held)) {
      mkdirSync(dirname(held), { recursive: true });
      writeFileSync(held, "1");
      while (Date.now() < step.until_ms) {
        await new Promise((r) => setTimeout(r, Math.min(200, step.until_ms! - Date.now())));
        if (!existsSync(root)) process.exit(1);
      }
    }
  }
  mkdirIn(dirname(counter));
  writeFileSync(counter, String(attempt + 1));
  done(`build: attempt ${attempt + 1}`);
}
