#!/usr/bin/env node
// The scripted agent of the local e2e runs, in place of `claude` (same command line: the
// template's flags, then `--` and the prompt). It reads what to do from the ticket, in
// `../job/ticket.md`, from a fenced block tagged `e2e`:
//
//   {"build": [<attempt 1>, <attempt 2>, ...], "review": ["changes", "approve", ...]}
//
// A build attempt is {"write": {path: text}, "remove": [path]}; the last one repeats. The
// attempt number travels in the tree, in `.e2e/attempt`, so a rework sees the one before.
// A review answers for the attempt at the head it reviews; "changes" carries one finding
// on the first line the diff adds. With no ticket (the account probe) it only answers.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

interface Build {
  write?: Record<string, string>;
  remove?: string[];
}
interface Plan {
  build?: Build[];
  review?: ("approve" | "changes")[];
}

const job = join(process.cwd(), "..", "job");
const done = (result: string) => {
  console.log(JSON.stringify({ type: "system", subtype: "init" }));
  console.log(JSON.stringify({
    type: "result", subtype: "success", is_error: false, result, num_turns: 1,
    usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  }));
};

const ticketFile = join(job, "ticket.md");
if (!existsSync(ticketFile)) {
  done("ok");
  process.exit(0);
}
const block = /```e2e\n([\s\S]*?)```/.exec(readFileSync(ticketFile, "utf8"));
const plan: Plan = block === null ? {} : JSON.parse(block[1]!);
const attempt = existsSync(".e2e/attempt") ? Number(readFileSync(".e2e/attempt", "utf8")) : 0;
const pick = <T>(list: readonly T[] | undefined, i: number): T | undefined => (list === undefined || list.length === 0 ? undefined : list[Math.min(i, list.length - 1)]);

if (existsSync(join(job, "diff.patch"))) {
  const verdict = pick(plan.review, attempt - 1) ?? "approve";
  const diff = readFileSync(join(job, "diff.patch"), "utf8");
  const findings: { path: string; line: number; text: string }[] = [];
  if (verdict === "changes") {
    let path = "";
    let line = 0;
    for (const l of diff.split("\n")) {
      const file = /^\+\+\+ b\/(.+)$/.exec(l);
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l);
      if (file) path = file[1]!;
      else if (hunk) line = Number(hunk[1]) - 1;
      else if (l.startsWith("+") && path !== "" && path !== ".e2e/attempt") {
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
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  for (const path of step.remove ?? []) rmSync(path, { force: true, recursive: true });
  mkdirSync(".e2e", { recursive: true });
  writeFileSync(".e2e/attempt", String(attempt + 1));
  done(`build: attempt ${attempt + 1}`);
}
