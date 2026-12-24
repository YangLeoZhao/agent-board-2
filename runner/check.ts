// The factory's own check of a doctor's proposal (#406; the server's side is server/door-api.ts). A runner that
// has just asked for work and got none asks which proposals are open, judges one in a sandbox and answers four
// yes-or-no questions. It takes no lease. No answer counts as no: whatever goes wrong here, nothing is sent and the runner goes on to its next job.
//
// The sandbox gets three files, all from the server's reply, and the model token: no clone, no GitHub token. What
// the files say is material to judge. The session's answer counts only as a form with exactly the right fields.

import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { noteOk } from "../core/door.ts";
import { QUESTIONS, type Answers, type Config, type ProposalId } from "../core/types.ts";
import { holdsToken, LEAK_NOTE, probe, readToken } from "./account.ts";
import { runAgent } from "./agent.ts";
import { CHECK_PROMPT } from "./check-prompt.ts";
import { exactKeys, readRegular } from "./job.ts";
import type { OpenProposal } from "./replies.ts";
import type { Sandbox, Sandboxes } from "./sandbox.ts";
import { isFinal, SERVER_TIMEOUTS_MS, ServerHttpError, type Checker } from "./server.ts";
import { every, sleep } from "./timers.ts";

// A checking runner asks for no work, so the server does not see it, and after `no_runner_s` (600 s) unseen a waiting job
// raises an alert. So everything between two lease requests has a limit (check.test.ts pins the sum):
//   the lease request that found no work, 40 s, and the question of what to check, 20 s (SERVER_TIMEOUTS_MS)
//   the check, 300 s, and the end of its machine, 30 s
//   then either the account's probe, 90 s, and the end of its machine, 30 s; or three sendings of 30 s and waits of 5 and 10 s
export const CHECK_WALL_MS = 300_000; // from the start of the machine to the form
export const COPY_MS = 20_000; // the last part of it, kept for ending the session and reading its form
export const PROBE_LIMIT_MS = 90_000; // from the start of the probe's machine to its answer
export const TEARDOWN_MS = 30_000; // after a limit: a machine not gone by then is left to go on its own
export const POSTS = 3;
export const RETRY_MS = 5_000; // before the second sending, and twice that before the third
export const UNSEEN_MAX_MS = SERVER_TIMEOUTS_MS.lease + SERVER_TIMEOUTS_MS.heartbeat + CHECK_WALL_MS + TEARDOWN_MS
  + Math.max(PROBE_LIMIT_MS + TEARDOWN_MS, POSTS * SERVER_TIMEOUTS_MS.report + 3 * RETRY_MS); // 510 s

export const ASK_MS = 30_000; // how often a session under way asks whether its proposal is still open
export const TRIES = 2; // sessions without a form per proposal in this process
const CHECK_MAX = 64 * 1024; // bytes of check.json

// What this process remembers from one check to the next.
export class CheckMemory {
  readonly tries = new Map<ProposalId, number>(); // sessions started, by proposal; TRIES once one gave an answer
  refused = false; // the server has said that this key may not check, and it is in the log
}

export interface CheckDeps {
  server: Checker;
  config: Config;
  sandboxes: Sandboxes;
  tokenFile: string;
  workDir: string;
  memory: CheckMemory;
  log: (line: string) => void;
  // For tests, in place of the constants above.
  wallMs?: number;
  copyMs?: number;
  probeMs?: number;
  teardownMs?: number;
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
  // Of a key written twice JSON.parse keeps the last: a no, then a yes. Every string of the text in turn; a key has a colon after it.
  const keys = [...text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g)].filter((m) => m[1] !== undefined);
  if (keys.length !== QUESTIONS.length + 1) return null;
  const a = v as Record<keyof Answers, unknown>;
  return QUESTIONS.every((q) => typeof a[q] === "boolean") && noteOk(a.note) ? (v as Answers) : null; // the server's own rule for a note
}

// What is sent when the token is in what the session wrote: a no, and none of the session's words.
const LEAK_VETO: Answers = { addresses_failure: false, within_ask: false, weakens_nothing: false, small_enough: false, note: LEAK_NOTE };

// At most one check. Returns "account" if its session failed and the model account then failed its probe.
export async function checkOnce(d: CheckDeps, stop: AbortSignal): Promise<"account" | null> {
  const { tries } = d.memory;
  try {
    const x = (await openProposals(d)).find((p) => (tries.get(p.id) ?? 0) < TRIES);
    if (x === undefined || stop.aborted) return null;
    const token = await readToken(d.tokenFile);
    const n = (tries.get(x.id) ?? 0) + 1;
    tries.set(x.id, n);
    d.log(`runner: P${x.id}: checking the fix proposed for T${x.parent.id}, try ${n}`);
    const got = await within(d.wallMs ?? CHECK_WALL_MS, d, stop, (signal) => judge(d, x, n, token, signal));
    if (stop.aborted) return null;
    if (got === "failed") {
      const ok = await within(d.probeMs ?? PROBE_LIMIT_MS, d, stop, (signal) => probe(d.sandboxes, d.config, d.config.models.review, token, d.log, signal));
      return ok === false ? "account" : null;
    }
    if (got === null) return null;
    await send(d, x.id, got, stop);
  } catch (e) {
    d.log(`runner: check: ${e instanceof Error ? e.message : String(e)}`);
  }
  return null;
}

// None, too, where this key opens no such door. A server from before the door answers 401 or 404. This one answers 403
// to a runner without `review`: no pass will ever come from it, so the log says so, once.
async function openProposals(d: CheckDeps): Promise<OpenProposal[]> {
  try {
    const open = await d.server.proposals();
    d.memory.refused = false;
    return open;
  } catch (e) {
    if (!(e instanceof ServerHttpError) || ![401, 403, 404].includes(e.status)) throw e;
    if (e.status === 403 && !d.memory.refused) {
      d.memory.refused = true;
      d.log("runner: check: the server refuses this runner's key (403): it is registered without `review`, so it checks no proposal");
    }
    return [];
  }
}

// `work` under a limit. At `ms` its signal ends whatever runs, a machine that is still starting included; TEARDOWN_MS
// later it is waited for no more, and gives nothing.
async function within<T>(ms: number, d: CheckDeps, stop: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T | null> {
  const late = new AbortController();
  const over = new AbortController();
  const limit = setTimeout(() => {
    d.log(`runner: check: its limit of ${ms / 1000} s has passed: it is ended`);
    late.abort();
  }, ms);
  const leave = setTimeout(() => over.abort(), ms + (d.teardownMs ?? TEARDOWN_MS));
  const left = new Promise<null>((r) => over.signal.addEventListener("abort", () => {
    d.log("runner: check: its machine is not gone yet: the runner goes on without waiting for it");
    r(null);
  }));
  try {
    return await Promise.race([work(AbortSignal.any([late.signal, stop])), left]);
  } finally {
    clearTimeout(limit);
    clearTimeout(leave);
  }
}

// One session: its answers, "failed", or null if it left no valid form or was ended by `ending` or by the proposal closing.
async function judge(d: CheckDeps, x: OpenProposal, n: number, token: string, ending: AbortSignal): Promise<Answers | "failed" | null> {
  const started = performance.now();
  const log = (l: string) => d.log(`runner: P${x.id}: ${l}`);
  // Once a form is read it is this process's answer, whether or not it still gets out of here and is delivered:
  // another session could say yes where this one said no.
  const settled = () => void d.memory.tries.set(x.id, TRIES);
  const dir = join(d.workDir, `check-${x.id}-${n}`);
  const closed = new AbortController();
  const signal = AbortSignal.any([closed.signal, ending]);
  let sandbox: Sandbox | null = null;
  const kill = () => void sandbox?.destroy().catch(() => {});
  signal.addEventListener("abort", kill);
  const asking = new AbortController();
  void every(d.askMs ?? ASK_MS, AbortSignal.any([asking.signal, signal]), async () => {
    const open = await openProposals(d).catch((e: unknown) => (asking.signal.aborted || log(`asking again: ${String(e)}`), null));
    if (open === null || asking.signal.aborted || signal.aborted || open.some((p) => p.id === x.id)) return;
    log("closed while it was checked: the session is stopped");
    closed.abort();
  });
  try {
    const files = join(dir, "job");
    await rm(dir, { recursive: true, force: true }); // a runner killed mid-check left it
    await mkdir(files, { recursive: true });
    for (const [name, text] of Object.entries(checkFiles(x))) await writeFile(join(files, name), text);
    sandbox = await d.sandboxes.create(signal);
    if (signal.aborted) return null;
    await sandbox.copyIn(files, sandbox.job, () => true);
    const { models, agent } = d.config;
    const fill = { "{prompt}": CHECK_PROMPT, "{model}": models.review, "{effort}": models.effort, "{max_turns}": String(agent.max_turns) };
    const left = (d.wallMs ?? CHECK_WALL_MS) - (d.copyMs ?? COPY_MS) - (performance.now() - started);
    if (left <= 0) return log("its machine took too long to start: no session"), null;
    const outcome = await runAgent(sandbox, agent.review, fill, token, left);
    if (signal.aborted) return null;
    const file = join(dir, "check.json");
    const text = await sandbox.copyOut(join(sandbox.job, "check.json"), file, () => false, CHECK_MAX)
      .then(() => readRegular(file, CHECK_MAX)).catch(() => null);
    // Before anything else is read from it, and however the session ended: a no is always safe to send.
    if (holdsToken(text ?? "", token) || holdsToken(JSON.stringify(outcome.result), token)) {
      log("the model token is in the session's output: a no is sent, without the session's words");
      settled();
      return LEAK_VETO;
    }
    const answers = outcome.ok && text !== null ? parseCheck(text) : null;
    if (answers !== null) settled();
    if (signal.aborted) return null;
    // Of what the model wrote, nothing goes into the log: the summary alone, without the last lines of its output.
    if (!outcome.ok) return log(`nothing is sent: ${outcome.failure!.split("\n")[0]}`), "failed";
    if (answers === null) log("check.json is not a valid form, nothing is sent");
    return answers;
  } catch (e) {
    if (signal.aborted) return null; // the sandbox was destroyed under it
    throw e;
  } finally {
    asking.abort();
    signal.removeEventListener("abort", kill);
    await sandbox?.destroy().catch((e: unknown) => log(`the sandbox was not removed: ${String(e)}`));
    await rm(dir, { recursive: true, force: true });
  }
}

// The same form under the same key each time, so an answer whose reply was lost is not a second one.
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
    await sleep(n * (d.retryMs ?? RETRY_MS), stop);
  }
}
