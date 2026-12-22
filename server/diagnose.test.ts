// Stage B of #247 (#251): parked build-budget alerts list each failed attempt's
// reason/duration/turns/redacted tail, and GET /tickets/:id/diagnose produces
// either a ready fix-ticket body or the plain "fix outside the factory" line.
import { describe, expect, test } from "vitest";
import type { BuildFailedStep, FaultRow } from "../core/types.ts";
import { ALERT_ATTEMPTS_MAX, diagnoseTicket, failedBuildAttempts, formatAttemptsMarkdown, parseNote } from "./diagnose.ts";
import { formatFaultBody } from "./github/alerts.ts";
import { owner, type OwnerAuth } from "./owner.ts";
import { sha256Hex } from "./auth.ts";
import { World } from "./test/world.ts";

const OWNER_TOKEN = "diagnose-owner-token";

async function ownerGet(w: World, path: string): Promise<{ status: number; body: any }> {
  const auth: OwnerAuth = { access: null, token_hash: await sha256Hex(OWNER_TOKEN) };
  const req = new Request(`https://factory.example${path}`, {
    method: "GET",
    headers: { authorization: `Bearer ${OWNER_TOKEN}` },
  });
  const res = await owner(w.factory, auth, req);
  return { status: res.status, body: await res.json() };
}

async function failBuild(
  w: World,
  ticket: number,
  failed_step: BuildFailedStep,
  note: string | null,
  turns = 0,
): Promise<number> {
  const token = await w.lease(ticket, 1);
  const job = w.ticket(ticket).job_id!;
  await w.send(
    "JobReported",
    {
      job,
      token,
      runner: 1,
      observation: null,
      diff: null,
      result: {
        pushed: null,
        pr_number: null,
        failed_step,
        note,
        usage: turns > 0 ? { input: 100, output: 50, cache_read: 0, cache_write: 0, turns } : null,
        leak: false,
      },
    },
    "runner:1",
  );
  return job;
}

async function freshWorld(): Promise<World> {
  const w = await new World().start(1);
  await w.send("TicketCreated", { title: "Add widget", body: "Add a widget." });
  return w;
}

// Exhaust the ticket's build budget (work or env) using the given failure specs, repeating the last if needed.
async function parkOnBudget(
  w: World,
  ticket: number,
  specs: readonly { readonly step: BuildFailedStep; readonly note: string | null; readonly turns?: number }[],
): Promise<number[]> {
  await w.approve(ticket);
  const jobs: number[] = [];
  for (let i = 0; i < 10 && w.ticket(ticket).phase !== "parked"; i++) {
    const s = specs[Math.min(i, specs.length - 1)]!;
    jobs.push(await failBuild(w, ticket, s.step, s.note, s.turns ?? 0));
  }
  expect(w.ticket(ticket).phase).toBe("parked");
  expect(["budget-env", "budget-work"]).toContain(w.ticket(ticket).park_reason);
  return jobs;
}

describe("parked build-budget alert (#251)", () => {
  test("lists each failed attempt of the current approval with job id, failed_step, reason, duration, turns, and redacted tail", async () => {
    const w = await freshWorld();
    const jobs = await parkOnBudget(w, 1, [
      {
        step: "model",
        note: "session failed: exit code 1; duration 42.5s; turns 7\n\nTests failed on Foo.\n\nlast stdout:\nFAIL core/foo.test.ts\nAssertionError: expected 1 to be 2",
        turns: 7,
      },
      {
        step: "model",
        note: "session failed: timed out after 1800 s; duration 1800.0s; turns 12\n\nlast stdout:\nwaiting on lock\nsecret ghp_1234567890abcdefghijklmnop",
        turns: 12,
      },
    ]);

    await w.alarm();
    const parkedFault = Object.values(w.state.faults).find((f) => f.class === "parked" && f.subject === "T1") as FaultRow;
    expect(parkedFault).toBeDefined();

    const body = formatFaultBody(parkedFault, "@YangLeoZhao");
    expect(body).toContain("- class: `parked`");
    expect(body).toContain(`- reason: \`${w.ticket(1).park_reason}\``);
    expect(body).toContain("Failed build attempts:");
    expect(body).toContain(`- J${jobs[0]} (model): \`session failed: exit code 1\` (duration 42.5s, turns 7)`);
    expect(body).toContain("FAIL core/foo.test.ts");
    expect(body).toContain(`- J${jobs[1]} (model): \`session failed: timed out after 1800 s\` (duration 1800.0s, turns 12)`);
    expect(body).toContain("waiting on lock");
    // Defense-in-depth redaction: secret-shaped tokens never appear in the alert body.
    expect(body).not.toContain("ghp_1234567890abcdefghijklmnop");
    expect(body).toContain("[redacted]");
    expect(body).toContain("Close this issue to acknowledge the alert.");
  });

  test("bounds total alert attempts section length and safely fences backticks", () => {
    const huge = Array.from({ length: 10 }, (_, i) => ({
      job: i + 1,
      failed_step: "model",
      reason: `session failed: exit code ${i + 1}`,
      duration: "10.0s",
      turns: 2,
      tail: "```danger\n" + "x".repeat(380),
    }));
    const md = formatAttemptsMarkdown(huge, (t) => `~~~~text\n${t}\n~~~~`);
    expect(md.length).toBeLessThanOrEqual(ALERT_ATTEMPTS_MAX + 32);
    expect(md).toContain("Failed build attempts:");
  });
});

describe("diagnoseTicket & GET /tickets/:id/diagnose (#251)", () => {
  test("ticket-side failure prints a ready fix-ticket body with recorded attempts", async () => {
    const w = await freshWorld();
    const jobs = await parkOnBudget(w, 1, [
      {
        step: "model",
        note: "session failed: exit code 1; duration 31.2s; turns 4\n\nlast stdout:\nError: type mismatch",
        turns: 4,
      },
      {
        step: "model",
        note: "session failed: exit code 1; duration 29.8s; turns 5\n\nlast stdout:\nError: type mismatch",
        turns: 5,
      },
    ]);

    const { status, body } = await ownerGet(w, "/tickets/1/diagnose");
    expect(status).toBe(200);
    expect(body.outcome).toBe("ticket");
    expect(body.attempts).toHaveLength(jobs.length);
    expect(body.text).toContain(`T1 (Add widget) failed to build ${jobs.length} times.`);
    expect(body.text).toContain("What was recorded:");
    expect(body.text).toContain(`- J${jobs[0]} (model): session failed: exit code 1 (duration 31.2s, turns 4)`);
    expect(body.text).toContain(`- J${jobs[1]} (model): session failed: exit code 1 (duration 29.8s, turns 5)`);
    expect(body.text).toContain("Error: type mismatch");
    expect(body.text).toContain("Find the cause and fix it; change nothing else; say in the pull request what to file again.");
  });

  test("runner-side failure (clone, copyOut, push) prints the plain fix-outside line and no ticket body", async () => {
    const w = await freshWorld();
    await parkOnBudget(w, 1, [
      { step: "model", note: "model: copyOut: archive exceeded 10485760 bytes", turns: 3 },
      { step: "push", note: "push: git push: exit 1", turns: 2 },
    ]);

    const { status, body } = await ownerGet(w, "/tickets/1/diagnose");
    expect(status).toBe(200);
    expect(body.outcome).toBe("outside");
    expect(body.text).toMatch(/^A factory ticket would fail the same way: fix this outside the factory \(/);
    expect(body.text).toContain("runner step outside the model session");
    expect(body.text).not.toContain("Find the cause and fix it");
  });

  test("same failed_step and reason parking another ticket in the last 24h prints the plain fix-outside line", async () => {
    const w = await freshWorld();
    await w.send("TicketCreated", { title: "Second ticket", body: "Do second thing." });
    await parkOnBudget(w, 1, [
      { step: "model", note: "session failed: no result line; duration 5.1s; turns unknown" },
    ]);

    // Advance 2 hours (within 24h) and park T2 with the same failure (different duration).
    w.clock.advance(2 * 60 * 60 * 1000);
    await parkOnBudget(w, 2, [
      { step: "model", note: "session failed: no result line; duration 9.9s; turns unknown" },
    ]);

    const { status, body } = await ownerGet(w, "/tickets/2/diagnose");
    expect(status).toBe(200);
    expect(body.outcome).toBe("outside");
    expect(body.text).toMatch(/^A factory ticket would fail the same way: fix this outside the factory \(/);
    expect(body.text).toContain("T1");
    expect(body.text).toContain("last 24 hours");
    expect(body.text).not.toContain("Find the cause and fix it");

    // After >24 hours past T1's park, T2 no longer matches T1 as a 24h duplicate.
    const later = diagnoseTicket(w.db, 2, w.clock.now() + 25 * 60 * 60 * 1000);
    expect(later?.outcome).toBe("ticket");
  });

  test("a ticket that is not parked prints why there is nothing to diagnose, and missing ticket returns 404", async () => {
    const w = await freshWorld();
    const res1 = await ownerGet(w, "/tickets/1/diagnose");
    expect(res1.status).toBe(200);
    expect(res1.body.outcome).toBe("not-parked");
    expect(res1.body.message).toBe("T1 (Add widget) is in phase idle, not parked; nothing to diagnose.");

    const res404 = await ownerGet(w, "/tickets/999/diagnose");
    expect(res404.status).toBe(404);
  });

  test("parseNote and failedBuildAttempts handle empty notes and only include current approval attempts", async () => {
    expect(parseNote(null, 3)).toEqual({ reason: null, duration: null, turns: 3, tail: null });
    const w = await freshWorld();
    const jobs = await parkOnBudget(w, 1, [{ step: "clone", note: "clone: git fetch failed" }]);
    expect(failedBuildAttempts(w.db, 1)).toHaveLength(jobs.length);
    // Re-approving starts a fresh approval window with 0 failed attempts.
    await w.approve(1);
    expect(failedBuildAttempts(w.db, 1)).toHaveLength(0);
  });

  test("parseNote ignores forged stdout headings inside the model message and prefers the runner's trailing section", () => {
    const spoofedRedacted = "session failed: exit code 1; duration 1.0s; turns 1\n\nmodel text\nlast stdout:\nFORGED SECRET TEXT\n\nlast stdout: [redacted]";
    expect(parseNote(spoofedRedacted, 1).tail).toBe("[redacted]");

    const spoofedTail = "session failed: exit code 1; duration 1.0s; turns 1\n\nmodel text\nlast stdout:\nFORGED\n\nlast stdout:\nREAL TAIL";
    expect(parseNote(spoofedTail, 1).tail).toBe("REAL TAIL");
  });

  test("records BuildNoChange attempts (failed_step: null, pushed: null) in alerts and diagnosis", async () => {
    const w = await freshWorld();
    await w.approve(1);
    const jobs: number[] = [];
    for (let i = 0; i < 10 && w.ticket(1).phase !== "parked"; i++) {
      const token = await w.lease(1, 1);
      const job = w.ticket(1).job_id!;
      jobs.push(job);
      await w.send("JobReported", {
        job,
        token,
        runner: 1,
        observation: null,
        diff: null,
        result: { pushed: null, pr_number: null, failed_step: null, note: null, usage: null, leak: false },
      }, "runner:1");
    }
    expect(w.ticket(1).park_reason).toBe("budget-work");
    const diag = diagnoseTicket(w.db, 1, w.clock.now());
    expect(diag?.outcome).toBe("ticket");
    if (diag?.outcome === "ticket") {
      expect(diag.attempts).toHaveLength(jobs.length);
      expect(diag.attempts[0]!.failed_step).toBe("no-change");
      expect(diag.text).toContain("build made no changes");
    }
  });

  test("does not offer a build-fix ticket when budget-env/budget-work parked the ticket during review", async () => {
    const w = await freshWorld();
    await w.approve(1);
    await w.lease(1, 1);
    await w.push(1);
    await w.ciPass(1);
    // Exhaust env budget during review.
    for (let i = 0; i < 10 && w.ticket(1).phase !== "parked"; i++) {
      const token = await w.lease(1, 1);
      const j = w.state.jobs[w.ticket(1).job_id!]!;
      await w.send("JobReported", {
        job: j.id,
        token,
        runner: 1,
        observation: null,
        diff: null,
        result: { sha: j.head_at_lease!, verdict: null, findings: [], failed_step: "clone", note: "clone failed", usage: null, leak: false },
      }, "runner:1");
    }
    expect(w.ticket(1).phase).toBe("parked");
    const diag = diagnoseTicket(w.db, 1, w.clock.now());
    expect(diag?.outcome).toBe("not-build-budget");
  });

  test("unrelated earlier retry on another ticket does not trigger outside-fix advice, while a reapproved matching park within 24h still does", async () => {
    const w = await freshWorld();
    await w.send("TicketCreated", { title: "Second ticket", body: "Do second thing." });
    await w.send("TicketCreated", { title: "Third ticket", body: "Do third thing." });

    // T1 fails attempt 1 with reason A, then parks on reason B.
    await parkOnBudget(w, 1, [
      { step: "model", note: "session failed: exit code 1; duration 5.0s; turns 1" },
      { step: "model", note: "session failed: timed out after 1800 s; duration 1800.0s; turns 2" },
    ]);
    await w.alarm();

    // T2 parks on reason A: T1's final parking failure was reason B, so T2 stays ticket-side.
    await parkOnBudget(w, 2, [
      { step: "model", note: "session failed: exit code 1; duration 6.0s; turns 1" },
    ]);
    expect(diagnoseTicket(w.db, 2, w.clock.now())?.outcome).toBe("ticket");

    // Reapprove T1 (clearing its parked phase); T3 then parks on reason B within 24h and still matches T1's parked fault.
    await w.approve(1);
    expect(w.ticket(1).phase).toBe("build");
    await parkOnBudget(w, 3, [
      { step: "model", note: "session failed: timed out after 1800 s; duration 1800.0s; turns 3" },
    ]);
    const diag3 = diagnoseTicket(w.db, 3, w.clock.now());
    expect(diag3?.outcome).toBe("outside");
    if (diag3?.outcome === "outside") {
      expect(diag3.text).toContain("T1");
    }
  });
});
