// What the scenarios share: a ticket created and approved, and the spec actions its log holds.
import type { Logged, Owner, Ticket } from "../owner.ts";
import type { CiRule, Plan, World } from "../world.ts";

let n = 0;
const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;

// A file no earlier ticket or round made: a build asked for one already on main changes nothing,
// opens no PR, and spends rework (BuildNoChange). `dir` is "owned" for the owner's paths.
export function fresh(name: string, dir = "e2e"): { path: string; text: string; words: string } {
  const path = `${dir}/${name}-${RUN}-${++n}.txt`;
  return { path, text: `${name}\n`, words: `Add a file \`${path}\` containing exactly the line \`${name}\`. Change nothing else.` };
}

// A ticket for one scenario: its words, the scripted agent's plan, approved at once.
// How many tickets the scenarios have made: the replay must give back every one of them.
export const made = { tickets: 0 };

export async function approved(w: World, scenario: string, words: string, plan: Plan): Promise<number> {
  made.tickets++;
  const id = await w.owner.create(`e2e ${scenario}.${++n}: ${words.split(".")[0]!.slice(0, 60)}`, w.body(words, plan));
  await w.owner.approve(id);
  return id;
}

// Every spec action the ticket's taken events carry, in order.
export async function actions(o: Owner, id: number): Promise<string[]> {
  return (await o.events(id)).filter((e) => e.rejected === null).flatMap((e) => [...e.actions]);
}

export const waitingOn = (o: Owner, id: number, on: string, ms: number): Promise<Ticket> => o.until(id, `waiting on ${on}`, (t) => t.waiting.on === on, ms);

// How long a killed runner's lease may take to run out and be seen expired: the lease ends at most lease_ttl_s
// after its last heartbeat and the server's alarm fires then; twice that and half a minute for the reads. Not
// the world's patience, which is for a model's usage limit (#237).
export const leaseBoundMs = (w: World): number => (2 * JSON.parse(w.configText).timers.lease_ttl_s + 30) * 1000;

// A runner is online as the server counts one (server/owner.ts ONLINE_MS): enabled, and seen within two minutes.
// A scenario starts only with one, and fails at once, saying so, when none comes within `ms` (#237).
export const RUNNER_ONLINE_MS = 120_000;
export async function runnerOnline(w: World, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    const rs = await w.owner.runners();
    if (rs.some((r) => r.enabled && r.last_seen_at !== null && r.last_seen_at > Date.now() - RUNNER_ONLINE_MS)) return;
    if (Date.now() > end) {
      const seen = rs.map((r) => `${r.name}${r.enabled ? "" : " (disabled)"} last seen ${r.last_seen_at === null ? "never" : new Date(r.last_seen_at).toISOString()}`);
      throw new Error(`no runner online after ${ms} ms: ${seen.join(", ") || "no runners"}`);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

export async function eventually(what: string, holds: () => Promise<boolean>, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!(await holds())) {
    if (Date.now() > end) throw new Error(`not seen after ${ms} ms: ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

// A branch's CI rule file (scripts/e2e/fake-github.ts; the sandbox's `ci` job reads the same file).
// No scenario leaves a rule to a reviewer's reading of the ticket (#207): a rule the ticket asks for is
// in its final diff exactly as asked, and one that only holds CI is pushed by the scenario (`holdCi`)
// and taken out again before a review sees it.
export const ciRuleFile = (ticket: number) => `.e2e/ci/T${ticket}`;

// Once the build has opened its PR, the scenario pushes a rule to the branch (an OtherPush) and
// returns the ticket in `ci` at that push, where the rule holds it.
export async function holdCi(w: World, id: number, rule: CiRule): Promise<Ticket> {
  const t = await w.owner.until(id, "with a PR", (x) => x.pr_number !== null && x.branch !== null, w.patienceMs);
  const sha = await w.push(t.branch!, { [ciRuleFile(id)]: `${rule}\n` }, "the scenario holds CI");
  return w.owner.until(id, "in ci at the scenario's push", (x) => x.phase === "ci" && x.head_sha === sha, w.patienceMs);
}

// Leo approves the PR each time the ticket asks, from the ask at `asked`, until it merges. Returns the merged
// ticket; a fourth ask fails. Whether each ask was due is `ownerAsks`'s to judge.
export async function answerAsks(w: World, id: number, asked: string, pr: number, max = 3): Promise<Ticket> {
  for (let asks = 1; ; asks++) {
    w.log(`the owner approves T${id} at ${asked.slice(0, 8)} (ask ${asks})`);
    await w.approvePr(pr, asked);
    const t = await w.owner.until(id, "merged, or asking the owner again", (x) => x.phase === "merged" || (x.waiting.on === "owner:github-review" && x.head_sha !== asked), w.patienceMs, true);
    if (t.phase === "merged") return t;
    if (asks >= max) throw new Error(`T${id}: asked the owner ${asks + 1} times`);
    asked = t.head_sha!;
  }
}

// The reading an event carries, and the owner's approval it shows as the factory binds it (#180): the reviews
// that approve, and the diff the reading is of. The approval an `OwnerApprove` took is the one its reading shows.
const reading = (e: Logged): any => (e.kind === "PrObserved" ? e.payload : e.payload?.observation ?? null);
const shown = (r: any): string | null =>
  r?.owner_review?.state === "approved" && typeof r.diff_fp === "string" ? `${r.owner_review.id} for ${r.diff_fp}` : null;

// What a merged ticket's log says about asking the owner, read in order. An approval stands from `OwnerApprove`
// until one of the ways core clears `owner_ok` ends it (core/ticket.ts): `OwnerRevoke` (a reading or a refused
// merge without it), a branch update whose reading shows none (`clean-dismissed`), the factory's own new head
// (`BuildPush`: a rework after review changes, CI's blame or a conflicting update), a person's `OtherPush`, or
// `OwnerLaneChange`. Only the first of those after an approval ends it. An update with no approval standing ends
// nothing; a conflicting one ends nothing by itself (its rework's `BuildPush` does). Each ask after the first must
// follow such an ending since the last approval; any other is `unexplained`.
export function ownerAsks(log: readonly Logged[], mergedHead: string) {
  const ev = log.filter((e) => e.rejected === null);
  const updates: ("no-approval" | "kept" | "dismissed" | "conflict")[] = [];
  const ended = { revoked: 0, dismissedUpdate: 0, rebuilt: 0, otherPush: 0, laneChange: 0 };
  let [toOwner, ownerApprove, unexplained, standing, cause] = [0, 0, 0, false, false];
  let [accepted, atMerge] = [null as string | null, null as string | null];
  const end = (by: keyof typeof ended) => {
    if (!standing) return;
    ended[by]++;
    [standing, cause] = [false, true];
  };
  for (const e of ev) {
    if (e.kind === "MergeAnswered" && e.payload?.outcome === "merged") atMerge ??= standing ? accepted : null;
    for (const a of e.actions) {
      if (a === "OwnerApprove") [ownerApprove, standing, cause, accepted] = [ownerApprove + 1, true, false, shown(reading(e))];
      else if (a === "OwnerRevoke") end("revoked");
      else if (a === "BuildPush") end("rebuilt");
      else if (a === "OtherPush") end("otherPush");
      else if (a === "OwnerLaneChange") end("laneChange");
      else if (a === "UpdateBranch" && e.kind === "BranchAnswered") {
        const u = e.payload?.outcome === "conflict" ? "conflict" : !standing ? "no-approval" : shown(reading(e)) === accepted ? "kept" : "dismissed";
        updates.push(u);
        if (u === "dismissed") end("dismissedUpdate");
      } else if (a === "ToOwner" && ++toOwner > 1 && !cause) unexplained++;
    }
  }
  const merge = ev.findIndex((e) => e.kind === "MergeAnswered" && e.payload?.outcome === "merged");
  return {
    updates, toOwner, ownerApprove, unexplained, ended,
    endings: Object.values(ended).reduce((x, y) => x + y, 0),
    dismissed: ended.revoked + ended.dismissedUpdate,
    // The last reading of the merged head shows the very reviews the standing approval took, and the diff they were
    // taken for: the owner approved the diff that merged, whatever commit GitHub reported the reviews on.
    approvalOnMergedHead: merge > 0 && atMerge !== null && shown(ev.slice(0, merge).map(reading).filter((r) => r?.head_sha === mergedHead).at(-1)) === atMerge,
  };
}

// Whether the ticket's log took a person's push to `sha` as OtherPush.
export async function otherPushAt(o: Owner, id: number, sha: string): Promise<boolean> {
  return (await o.events(id)).some((e) => e.rejected === null && e.actions.includes("OtherPush") && (e.payload?.head_sha ?? e.payload?.observation?.head_sha) === sha);
}
