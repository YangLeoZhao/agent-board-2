// The factory's own check of a doctor's proposal (#406; the server's side is server/door-api.ts). Between jobs a
// runner asks which proposals are open, judges one in a sandbox and answers four yes-or-no questions. It takes no
// lease. No answer counts as no: whatever goes wrong here, nothing is sent and the runner goes on to its next job.
//
// The sandbox gets three files, all from the server's reply, and the model token: no clone, no GitHub token. What
// the files say is material to judge. The session's answer counts only as a form with exactly the right fields.

import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NOTE_MAX } from "../core/door.ts";
import { QUESTIONS, type Answers, type Config, type ProposalId } from "../core/types.ts";
import { holdsToken, LEAK_NOTE, probe, readToken } from "./account.ts";
import { runAgent } from "./agent.ts";
import { CHECK_PROMPT } from "./check-prompt.ts";
import { exactKeys, readRegular } from "./job.ts";
import type { OpenProposal } from "./replies.ts";
import type { Sandbox, Sandboxes } from "./sandbox.ts";
import { isFinal, type Checker } from "./server.ts";
import { every, sleep } from "./timers.ts";

export const CHECK_WALL_MS = 480_000; // the sandbox's start and the session: under `no_runner_s`, as a job may be waiting
export const ASK_MS = 30_000; // a runner not seen for 2 minutes counts as offline
export const TRIES = 2; // sessions per proposal in this process
export const POSTS = 5; // attempts to deliver one answer, the waits between them 1, 2, 4 and 8 s
const CHECK_MAX = 64 * 1024; // bytes of check.json

export interface CheckDeps {
  server: Checker;
  config: Config;
  sandboxes: Sandboxes;
  tokenFile: string;
  workDir: string;
  tries: Map<ProposalId, number>; // sessions started, by proposal
  log: (line: string) => void;
  wallMs?: number;
  askMs?: number;
  retryMs?: number;
}

// The sandbox's inputs. In proposal.md what happens afterwards comes first, so that no title or body can pose as it.
export function checkFiles(x: OpenProposal): Record<string, string> {
  return {
    "parent.md": `# T${x.parent.id}: ${x.parent.title}\n\n${x.parent.body}\n`,
    "failure.json": JSON.stringify({ park_reason: x.parent.park_reason, failure: x.failure }, null, 2),
    "proposal.md": `After the fix merges, the stopped ticket: \`${x.proposal.then}\`\n\n# ${x.proposal.title}\n\n${x.proposal.body}\n`,
  };
}

export function parseCheck(text: string): Answers | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!exactKeys(v, [...QUESTIONS, "note"])) return null;
  const a = v as Record<keyof Answers, unknown>;
  if (!QUESTIONS.every((q) => typeof a[q] === "boolean")) return null;
  return typeof a.note === "string" && a.note.length <= NOTE_MAX ? (v as Answers) : null;
}

// What is sent when the token is in what the session wrote: a no, and none of the session's words.
const LEAK_VETO: Answers = { addresses_failure: false, within_ask: false, weakens_nothing: false, small_enough: false, note: LEAK_NOTE };

// At most one check. Returns "account" if its session failed and the model account then failed its probe.
export async function checkOnce(d: CheckDeps, stop: AbortSignal): Promise<"account" | null> {
  try {
    const x = (await d.server.proposals()).find((p) => (d.tries.get(p.id) ?? 0) < TRIES);
    if (x === undefined || stop.aborted) return null;
    const token = await readToken(d.tokenFile);
    const got = await judge(d, x, token, stop);
    if (got === null || got === "account") return got;
    await send(d, x.id, got, stop);
  } catch (e) {
    d.log(`runner: check: ${e instanceof Error ? e.message : String(e)}`);
  }
  return null;
}

// The session's answers; null if there is no valid form, or the proposal closed meanwhile.
async function judge(d: CheckDeps, x: OpenProposal, token: string, stop: AbortSignal): Promise<Answers | "account" | null> {
  const started = performance.now();
  const log = (l: string) => d.log(`runner: P${x.id}: ${l}`);
  const n = (d.tries.get(x.id) ?? 0) + 1;
  d.tries.set(x.id, n);
  log(`checking the fix proposed for T${x.parent.id}, try ${n}`);

  const dir = join(d.workDir, `check-${x.id}-${n}`);
  const closed = new AbortController();
  const signal = AbortSignal.any([closed.signal, stop]);
  let sandbox: Sandbox | null = null;
  const kill = () => void sandbox?.destroy().catch(() => {});
  signal.addEventListener("abort", kill);
  // Asking keeps the runner seen, through the probe too, and shows when the proposal has closed.
  const asking = new AbortController();
  const asks = every(d.askMs ?? ASK_MS, AbortSignal.any([asking.signal, stop]), async () => {
    const open = await d.server.proposals().catch((e: unknown) => (log(`asking again: ${String(e)}`), null));
    if (open === null || closed.signal.aborted || asking.signal.aborted || open.some((p) => p.id === x.id)) return;
    log("closed while it was checked: the session is stopped");
    closed.abort();
  });
  try {
    const files = join(dir, "job");
    await rm(dir, { recursive: true, force: true }); // a runner killed mid-check left it
    await mkdir(files, { recursive: true });
    for (const [name, text] of Object.entries(checkFiles(x))) await writeFile(join(files, name), text);
    sandbox = await d.sandboxes.create();
    if (signal.aborted) return null;
    await sandbox.copyIn(files, sandbox.job, () => true);
    const { models, agent } = d.config;
    const fill = { "{prompt}": CHECK_PROMPT, "{model}": models.review, "{effort}": models.effort, "{max_turns}": String(agent.max_turns) };
    const left = (d.wallMs ?? CHECK_WALL_MS) - (performance.now() - started);
    const outcome = await runAgent(sandbox, agent.review, fill, token, Math.max(1, left));
    if (signal.aborted) return null;
    const file = join(dir, "check.json");
    const text = await sandbox.copyOut(join(sandbox.job, "check.json"), file, () => false, CHECK_MAX)
      .then(() => readRegular(file, CHECK_MAX)).catch(() => null);
    if (signal.aborted) return null;
    // Before anything else is read from it, and however the session ended: a no is always safe to send.
    if (holdsToken(text ?? "", token) || holdsToken(JSON.stringify(outcome.result), token)) {
      log("the model token is in the session's output: a no is sent, without the session's words");
      return LEAK_VETO;
    }
    if (!outcome.ok) {
      log(`the session failed, nothing is sent: ${outcome.failure}`);
      await sandbox.destroy().catch(() => {}); // one machine at a time (job.ts `session`)
      return (await probe(d.sandboxes, d.config, models.review, token, d.log, stop)) === false ? "account" : null;
    }
    const answers = text === null ? null : parseCheck(text);
    if (answers === null) log("check.json is not a valid form, nothing is sent");
    return answers;
  } catch (e) {
    if (signal.aborted) return null; // the sandbox was destroyed under it
    throw e;
  } finally {
    signal.removeEventListener("abort", kill);
    asking.abort();
    await asks;
    await sandbox?.destroy();
    await rm(dir, { recursive: true, force: true });
  }
}

// The same key each time, so an answer whose reply was lost is not a second one.
async function send(d: CheckDeps, id: ProposalId, answers: Answers, stop: AbortSignal): Promise<void> {
  const key = randomUUID();
  for (let n = 1; !stop.aborted; n++) {
    try {
      return d.log(`runner: P${id}: answered: ${await d.server.answer(id, key, answers)}`);
    } catch (e) {
      const last = isFinal(e) || n === POSTS;
      d.log(`runner: P${id}: answer: ${String(e)}${last ? "; not sent again" : ""}`);
      if (last) return;
    }
    await sleep((d.retryMs ?? 1000) * 2 ** (n - 1), stop);
  }
}
