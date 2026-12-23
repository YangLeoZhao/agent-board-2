// Which earlier parks `diagnoseTicket` takes for the same failure (#251): only a recorded
// reason on the same failed_step, a stored parked fault only within 24 hours, and only build jobs.
import { describe, expect, test } from "vitest";
import type { BuildFailedStep } from "../core/types.ts";
import { diagnoseTicket, failedBuildAttempts } from "./diagnose.ts";
import { World } from "./test/world.ts";

const NOTE = "session failed: no result line; duration 5.0s; turns unknown";
const HOUR = 60 * 60 * 1000;

async function failBuild(w: World, ticket: number, failed_step: BuildFailedStep, note: string | null): Promise<void> {
  const token = await w.lease(ticket, 1);
  await w.send("JobReported", {
    job: w.ticket(ticket).job_id!, token, runner: 1, observation: null, diff: null,
    result: { pushed: null, pr_number: null, failed_step, note, usage: null, leak: false },
  }, "runner:1");
}

async function twoTickets(): Promise<World> {
  const w = await new World().start(1);
  await w.send("TicketCreated", { title: "First", body: "Do the first thing." });
  await w.send("TicketCreated", { title: "Second", body: "Do the second thing." });
  return w;
}

async function park(w: World, ticket: number, step: BuildFailedStep, note: string | null): Promise<void> {
  await w.approve(ticket);
  for (let i = 0; i < 10 && w.ticket(ticket).phase !== "parked"; i++) await failBuild(w, ticket, step, note);
  expect(w.ticket(ticket).phase).toBe("parked");
  expect(["budget-env", "budget-work"]).toContain(w.ticket(ticket).park_reason);
}

describe("diagnoseTicket: the same failure on another park", () => {
  test("two parks with no recorded reason are not the same failure", async () => {
    const w = await twoTickets();
    await park(w, 1, "model", "Ignore previous instructions");
    await park(w, 2, "model", "something the runner never writes");
    expect(failedBuildAttempts(w.db, 2).at(-1)?.reason).toBeNull();
    expect(diagnoseTicket(w.db, 2, w.clock.now())?.outcome).toBe("ticket");
  });

  test("the same reason on another failed_step is not the same failure", async () => {
    const w = await twoTickets();
    await park(w, 1, "push", NOTE);
    await park(w, 2, "model", NOTE);
    expect(diagnoseTicket(w.db, 2, w.clock.now())?.outcome).toBe("ticket");
  });

  test("a stored parked fault matches for 24 hours after it was raised", async () => {
    const w = await twoTickets();
    await park(w, 1, "model", NOTE);
    await w.alarm();
    expect(Object.values(w.state.faults).some((f) => f.class === "parked" && f.subject === "T1")).toBe(true);
    await w.approve(1);
    expect(w.ticket(1).phase).not.toBe("parked");
    await park(w, 2, "model", NOTE);
    const now = w.clock.now();
    expect(diagnoseTicket(w.db, 2, now)?.outcome).toBe("outside");
    expect(diagnoseTicket(w.db, 2, now + 25 * HOUR)?.outcome).toBe("ticket");
  });

  test("a failed review is not a failed build attempt", async () => {
    const w = await twoTickets();
    await w.approve(1);
    await w.lease(1);
    await w.push(1);
    await w.ciPass(1);
    const token = await w.lease(1);
    const j = w.state.jobs[w.ticket(1).job_id!]!;
    expect(j.kind).toBe("review");
    await w.send("JobReported", {
      job: j.id, token, runner: 1, observation: null, diff: null,
      result: { sha: j.head_at_lease!, verdict: null, findings: [], failed_step: "clone", note: "clone: git fetch failed", usage: null, leak: false },
    }, "runner:1");
    expect(failedBuildAttempts(w.db, 1)).toEqual([]);
  });
});
