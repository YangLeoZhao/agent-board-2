// An outside reviewer's answer to a review (T196): recorded on its job, timed, and nothing more.
import { describe, expect, test } from "vitest";
import { FINDING_MAX, FINDINGS_MAX, gone, reviewOk, seatReviewOk } from "./outside.ts";
import { Run, initial, sha, withDoctor } from "./test/fixture.ts";
import type { Actor, EventPayloads, JobId, OutsideFinding, TicketId } from "./types.ts";

// With two runners, the doctor's key is 3 and the checker's 4.
const DOCTOR = 3;
const CHECKER = 4;

// A ticket whose review job is queued, and that job.
function atReview(): { run: Run; t: TicketId; j: JobId } {
  const run = new Run(withDoctor(initial(2)));
  const t = run.create();
  run.toReview(t);
  return { run, t, j: run.jobOf(t).id };
}

const FINDING: OutsideFinding = { path: "src/a.ts", line: 3, text: "this breaks the parser" };

function answer(run: Run, j: JobId, over: Partial<EventPayloads["OutsideReviewed"]> = {}, actor?: Actor) {
  const p: EventPayloads["OutsideReviewed"] = { runner: CHECKER, job: j, head: run.job(j).listed_head!, verdict: "changes", findings: [FINDING], ...over };
  return run.send("OutsideReviewed", p, null, actor ?? `runner:${p.runner}`);
}

const goneOf = (run: Run, j: JobId) => gone(run.job(j), run.ticket(run.job(j).ticket_id));

// Another push to the pull request, read by the server.
const push = (run: Run, t: TicketId, head: string) =>
  run.send("PrObserved", run.read(t, { head_sha: sha(head), ci: { sha: sha(head), state: "pending", runs: [] } }));

describe("an outside reviewer's answer", () => {
  test("before the review's lease: recorded, neither late nor moved, and nothing else changes", () => {
    const { run, t, j } = atReview();
    const before = run.state;
    expect(run.job(j).listed_head).toBe(sha(`head-${t}`));
    expect(run.job(j - 1)).toMatchObject({ kind: "build", listed_head: null });
    expect(goneOf(run, j)).toBeNull();
    const r = answer(run, j);
    expect(r).toMatchObject({ rejected: null, actions: [], effects: [], trace: [] });
    const at = run.ts;
    const outside = [{ runner: CHECKER, head: sha(`head-${t}`), verdict: "changes", findings: [FINDING], at, late: false, moved: false }];
    expect(run.state).toEqual({ ...before, jobs: { ...before.jobs, [j]: { ...before.jobs[j], outside } } });
    expect(r.rows).toEqual({ factory: null, tickets: [], jobs: [run.job(j)], runners: [], faults: [], proposals: [] });
    expect(run.job(j).inputs).toEqual(before.jobs[j]!.inputs);
  });

  test("the factory's own approval after an outside `changes` goes on towards the merge", () => {
    const { run, t, j } = atReview();
    answer(run, j, { verdict: "changes" });
    run.lease(t);
    expect(run.review(t, "approve").actions).toEqual(["Deliver", "ReviewApprove", "SlotGrant"]);
    expect(run.ticket(t)).toMatchObject({ phase: "merge", rev_yes: ["claude"] });
    expect(run.job(j).outside).toHaveLength(1);
  });

  test("a second answer by the same runner for the same job is refused", () => {
    const { run, j } = atReview();
    expect(answer(run, j).rejected).toBeNull();
    const before = run.state;
    expect(answer(run, j, { verdict: "approve", findings: [] }).rejected).toBe("not-enabled");
    expect(run.state).toBe(before);
  });

  test.each<[string, (run: Run, j: JobId) => ReturnType<typeof answer>, "invalid" | "not-enabled"]>([
    ["an actor that is not the payload's runner", (run, j) => answer(run, j, {}, `runner:${DOCTOR}`), "invalid"],
    ["an actor that is the owner", (run, j) => answer(run, j, {}, "owner:leo"), "invalid"],
    ["an unknown runner", (run, j) => answer(run, j, { runner: 99 }), "invalid"],
    ["an unknown job", (run, j) => answer(run, j, { job: 99 }), "invalid"],
    ["a null head", (run, j) => answer(run, j, { head: null as unknown as string }), "invalid"],
    ["a head in capitals", (run, j) => answer(run, j, { head: run.job(j).listed_head!.toUpperCase() }), "invalid"],
    ["a runner given as text", (run, j) => answer(run, j, { runner: String(CHECKER) as unknown as number }), "invalid"],
    ["a malformed verdict", (run, j) => answer(run, j, { verdict: "maybe" as "approve" }), "invalid"],
    ["a malformed finding", (run, j) => answer(run, j, { findings: [{ ...FINDING, line: 0 }] }), "invalid"],
    ["a disabled key", (run, j) => (run.send("RunnerDisabled", { runner: CHECKER }), answer(run, j)), "not-enabled"],
    ["the doctor's key, without check", (run, j) => answer(run, j, { runner: DOCTOR }), "not-enabled"],
    ["a factory runner's key, which may review but not check", (run, j) => answer(run, j, { runner: 1 }), "not-enabled"],
    ["a job that is not a review", (run, j) => answer(run, j, { job: j - 1 }), "not-enabled"],
    ["a head that is not the one the job is of", (run, j) => answer(run, j, { head: sha("elsewhere") }), "not-enabled"],
  ])("refused: %s", (_, send, why) => {
    const { run, j } = atReview();
    expect(run.job(j - 1).kind).toBe("build");
    const r = send(run, j);
    expect(r).toMatchObject({ rejected: why, actions: [], effects: [] });
    expect(run.job(j).outside).toEqual([]);
  });

  test("after MergeAnswered: late, and the review is not gone", () => {
    const { run, t, j } = atReview();
    run.lease(t);
    run.review(t, "approve");
    run.send("PrObserved", run.read(t));
    run.send("MergeAnswered", { ticket: t, outcome: "merged", merge_sha: sha("m1"), observation: null });
    expect(run.ticket(t).phase).toBe("merged");
    expect(goneOf(run, j)).toBeNull();
    expect(answer(run, j, { verdict: "approve", findings: [] }).rejected).toBeNull();
    expect(run.job(j).outside).toEqual([expect.objectContaining({ verdict: "approve", late: true, moved: false })]);
  });

  test("a push while the review is leased: moved, and an answer to the leased head is kept as moved", () => {
    const { run, t, j } = atReview();
    run.lease(t);
    const leased = run.job(j).head_at_lease!;
    push(run, t, "other");
    expect(run.ticket(t).head_sha).toBe(sha("other"));
    expect(goneOf(run, j)).toBe("moved");
    expect(answer(run, j, { head: sha("other") }).rejected).toBe("not-enabled");
    expect(answer(run, j, { head: leased }).rejected).toBeNull();
    expect(run.job(j).outside).toEqual([expect.objectContaining({ head: leased, late: false, moved: true })]);
  });

  test("a push before the lease: the listed head is moved, and the new one refused", () => {
    const { run, t, j } = atReview();
    const listed = run.job(j).listed_head!;
    push(run, t, "other");
    expect(run.ticket(t)).toMatchObject({ job_id: j, job_fresh: false, head_sha: sha("other") });
    expect(run.job(j)).toMatchObject({ head_at_lease: null, listed_head: listed });
    expect(goneOf(run, j)).toBe("moved");
    expect(answer(run, j, { head: sha("other") }).rejected).toBe("not-enabled");
    expect(answer(run, j, { head: listed }).rejected).toBeNull();
    expect(run.job(j).outside).toEqual([expect.objectContaining({ head: listed, late: false, moved: true })]);
  });

  test("a push before the lease, then an expired lease and a new one: the job keeps its listed head", () => {
    const { run, t, j } = atReview();
    const listed = run.job(j).listed_head!;
    push(run, t, "other");
    const token = run.lease(t);
    expect(run.job(j).head_at_lease).toBe(sha("other"));
    expect(run.send("LeaseExpired", { job: j, token }).rejected).toBeNull();
    run.lease(t);
    expect(run.ticket(t).job_id).toBe(j);
    expect(run.job(j)).toMatchObject({ state: "leased", head_at_lease: sha("other"), listed_head: listed });
    expect(goneOf(run, j)).toBe("moved");
    expect(answer(run, j, { head: sha("other") }).rejected).toBe("not-enabled");
    expect(answer(run, j, { head: listed }).rejected).toBeNull();
    expect(run.job(j).outside).toEqual([expect.objectContaining({ head: listed, moved: true })]);
  });

  test("a stopped job takes no later head", () => {
    const { run, t, j } = atReview();
    run.send("Stopped", { ticket: t });
    push(run, t, "later");
    expect(run.ticket(t)).toMatchObject({ phase: "hold", head_sha: sha("later") });
    expect(run.job(j).head_at_lease).toBeNull();
    expect(goneOf(run, j)).toBe("moved");
    expect(answer(run, j, { head: sha("later") }).rejected).toBe("not-enabled");
    expect(run.job(j).outside).toEqual([]);
  });

  test("a second check key may answer the same job, once", () => {
    const { run, j } = atReview();
    run.send("RunnerRegistered", { name: "outside-2", token_hash: "b".repeat(64), can: ["check"] });
    const second = run.state.next.runner - 1;
    expect(answer(run, j).rejected).toBeNull();
    expect(answer(run, j, { runner: second, verdict: "approve", findings: [] }).rejected).toBeNull();
    expect(answer(run, j, { runner: second }).rejected).toBe("not-enabled");
    expect(run.job(j).outside.map((a) => [a.runner, a.verdict])).toEqual([[CHECKER, "changes"], [second, "approve"]]);
  });

  test("an answer in phase merge is not late", () => {
    const { run, t, j } = atReview();
    run.lease(t);
    run.review(t, "approve");
    expect(run.ticket(t)).toMatchObject({ phase: "merge", merge_sha: null });
    expect(answer(run, j).rejected).toBeNull();
    expect(run.job(j).outside).toEqual([expect.objectContaining({ late: false, moved: false })]);
  });

  test("after a merge made outside the factory: late", () => {
    const { run, t, j } = atReview();
    run.send("PrObserved", run.read(t, { state: "closed", merged: true, merge_sha: sha("outside") }));
    expect(run.ticket(t)).toMatchObject({ phase: "parked", park_reason: "merged-outside", merge_sha: sha("outside") });
    expect(answer(run, j).rejected).toBeNull();
    expect(run.job(j).outside).toEqual([expect.objectContaining({ late: true, moved: false })]);
  });

  test("an outside finding, then the factory's own changes: the new build does not hold its text", () => {
    const { run, t, j } = atReview();
    answer(run, j);
    run.lease(t);
    expect(run.review(t, "changes").rejected).toBeNull();
    const build = run.jobOf(t);
    expect(build).toMatchObject({ kind: "build", cause: "review-changes", listed_head: null, outside: [] });
    expect(JSON.stringify(build)).not.toContain(FINDING.text);
    expect(run.job(j).outside).toEqual([expect.objectContaining({ findings: [FINDING] })]);
  });

  test("a stop, and a closed pull request: stopped", () => {
    const stopped = atReview();
    stopped.run.send("Stopped", { ticket: stopped.t });
    expect(stopped.run.ticket(stopped.t).phase).toBe("hold");
    expect(goneOf(stopped.run, stopped.j)).toBe("stopped");

    const closed = atReview();
    closed.run.send("PrObserved", closed.run.read(closed.t, { state: "closed" }));
    expect(closed.run.ticket(closed.t)).toMatchObject({ phase: "parked", park_reason: "pr-closed" });
    expect(goneOf(closed.run, closed.j)).toBe("stopped");
    expect(answer(closed.run, closed.j).rejected).toBeNull();
    expect(closed.run.job(closed.j).outside).toEqual([expect.objectContaining({ late: false, moved: false })]);
  });
});

describe("reviewOk", () => {
  const f = (over: Record<string, unknown> = {}) => ({ ...FINDING, ...over });
  const many = (n: number) => Array.from({ length: n }, (_, i) => f({ line: i + 1 }));
  test.each<[string, unknown, unknown, boolean]>([
    ["an approval with no finding", "approve", [], true],
    ["an approval with a finding", "approve", [f()], true],
    ["changes with one finding", "changes", [f()], true],
    ["a finding about the whole change", "changes", [f({ path: null, line: null })], true],
    ["a finding about a whole file", "changes", [f({ line: null })], true],
    ["a text with newlines and tabs", "changes", [f({ text: "one\n\ttwo" })], true],
    [`${FINDINGS_MAX} findings`, "changes", many(FINDINGS_MAX), true],
    [`${FINDINGS_MAX + 1} findings`, "changes", many(FINDINGS_MAX + 1), false],
    [`a text of ${FINDING_MAX} characters`, "changes", [f({ text: "x".repeat(FINDING_MAX) })], true],
    [`a text of ${FINDING_MAX + 1} characters`, "changes", [f({ text: "x".repeat(FINDING_MAX + 1) })], false],
    ["changes with no finding", "changes", [], false],
    ["no verdict", null, [], false],
    ["another verdict", "reject", [], false],
    ["findings that are not a list", "approve", {}, false],
    ["a finding that is null", "changes", [null], false],
    ["a finding that is a list", "changes", [["src/a.ts", 3, "x"]], false],
    ["a finding with another key", "changes", [f({ severity: "high" })], false],
    ["a finding without its line", "changes", [{ path: "src/a.ts", text: "x" }], false],
    ["an empty path", "changes", [f({ path: "", line: null })], false],
    ["a path with a newline", "changes", [f({ path: "src/a.ts\nb" })], false],
    ["a path with a bidirectional control", "changes", [f({ path: "src/\u202ea.ts" })], false],
    ["a line of 0", "changes", [f({ line: 0 })], false],
    ["a negative line", "changes", [f({ line: -1 })], false],
    ["a fractional line", "changes", [f({ line: 1.5 })], false],
    ["a line as text", "changes", [f({ line: "3" })], false],
    ["a line with no path", "changes", [f({ path: null, line: 3 })], false],
    ["an empty text", "changes", [f({ text: "" })], false],
    ["a blank text", "changes", [f({ text: " \n " })], false],
    ["a text with a control character", "changes", [f({ text: "a\u0000b" })], false],
    ["a text that is not text", "changes", [f({ text: 7 })], false],
  ])("%s: %s", (_, verdict, findings, ok) => {
    expect(reviewOk(verdict, findings)).toBe(ok);
  });
});

describe("seatReviewOk", () => {
  // The hidden characters, written out as the rule is: each single one, and each range by its ends.
  const SINGLE = [0x00ad, 0x034f, 0x061c, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180e, 0x3164, 0xfeff, 0xffa0];
  const RANGES: [number, number][] = [[0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x206f], [0xfff9, 0xfffb], [0xe0000, 0xe007f], [0xe0100, 0xe01ef]];
  const refused = [...SINGLE, ...RANGES.flat()];
  const hidden = (c: number) => SINGLE.includes(c) || RANGES.some(([a, b]) => c >= a && c <= b);
  const neighbours = [...new Set(refused.flatMap((c) => [c - 1, c + 1]))].filter((c) => !hidden(c));
  const hex = (c: number) => `U+${c.toString(16).toUpperCase().padStart(4, "0")}`;
  const inText = (ch: string) => [{ ...FINDING, text: `this breaks${ch} the parser` }];
  const inPath = (ch: string) => [{ ...FINDING, path: `src/a${ch}.ts` }];

  test("a finding with no path is refused, though a `check` key may send it", () => {
    const whole = [{ ...FINDING, path: null, line: null }];
    expect(reviewOk("changes", whole)).toBe(true);
    expect(seatReviewOk("changes", whole)).toBe(false);
    expect(seatReviewOk("changes", [FINDING])).toBe(true);
    expect(seatReviewOk("approve", [])).toBe(true);
  });

  test("what reviewOk refuses, it refuses", () => {
    expect(seatReviewOk("changes", [])).toBe(false);
    expect(seatReviewOk("changes", [{ ...FINDING, text: "a\u0000b" }])).toBe(false);
    expect(seatReviewOk("maybe", [FINDING])).toBe(false);
  });

  test.each(refused.map((c) => [hex(c), c]))("%s is refused in a text and in a path", (_, c) => {
    const ch = String.fromCodePoint(c);
    expect(seatReviewOk("changes", inText(ch))).toBe(false);
    expect(seatReviewOk("changes", inPath(ch))).toBe(false);
    expect(seatReviewOk("approve", [FINDING, ...inText(ch)])).toBe(false);
    // A `check` key's answer is as it was: the text is taken there.
    expect(reviewOk("changes", inText(ch))).toBe(true);
  });

  test.each(neighbours.map((c) => [hex(c), c]))("its neighbour %s is taken in a text and in a path", (_, c) => {
    const ch = String.fromCodePoint(c);
    expect(seatReviewOk("changes", inText(ch))).toBe(true);
    expect(seatReviewOk("changes", inPath(ch))).toBe(true);
  });

  test("unpaired surrogates are refused; a pair, and an emoji with U+FE0F, are taken", () => {
    for (const ch of ["\ud800", "\udbff", "\udc00", "\udfff", "\udc00\ud800"]) {
      expect(seatReviewOk("changes", inText(ch))).toBe(false);
      expect(seatReviewOk("changes", inPath(ch))).toBe(false);
    }
    for (const ch of ["\ud7ff", "\ue000", "\u{1f600}", "\u2764\ufe0f", "\u{1f44d}\u{1f3fd}"]) {
      expect(seatReviewOk("changes", inText(ch))).toBe(true);
      expect(seatReviewOk("changes", inPath(ch))).toBe(true);
    }
  });
});
