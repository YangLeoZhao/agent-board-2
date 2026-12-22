// The webhook as server/worker.ts mounts it on the factory (server/prod/webhook.ts): a signed
// delivery makes a ticket's PR, main, or the alert issues due now, and the alarm comes for
// them at once, not at the next sweep. It writes no row: `observe_due` is `step`'s (#209).
// An unsigned one changes nothing, the alarm included.
import { expect, test } from "vitest";
import { ALARM_MS } from "./do.ts";
import { signWebhook } from "./github/webhook.ts";
import { webhook } from "./prod/webhook.ts";
import { ENV, World } from "./test/world.ts";

const SECRET = "fake-webhook-secret";
const S = 1000;

async function deliver(w: World, event: string, body: object, signed = true): Promise<number> {
  const text = JSON.stringify(body);
  const req = new Request("http://factory/github/webhook", {
    method: "POST", body: text, headers: { "x-github-event": event, "x-hub-signature-256": signed ? signWebhook(text, SECRET) : "sha256=" + "0".repeat(64) },
  });
  return (await webhook(w.factory, SECRET, req)).status;
}

async function inCi(): Promise<[World, number]> {
  const w = await new World().start(1);
  const t = await w.create();
  await w.approve(t);
  await w.lease(t);
  await w.push(t);
  await w.alarm(); // main is read: the next reading of it waits a sweep
  return [w, t];
}

test("a signed delivery about the PR brings its reading forward to now", async () => {
  const [w, t] = await inCi();
  const pr = w.ticket(t).pr_number!;
  expect(w.ticket(t).observe_due).toBeGreaterThan(w.clock.now() + S); // a sweep away
  w.clock.advance(S);
  expect(await deliver(w, "pull_request", { pull_request: { number: pr, head: { sha: w.ticket(t).head_sha } }, repository: { full_name: ENV.config.repo.name } }, false)).toBe(401);
  expect(w.alarms.at(-1)).not.toBe(w.clock.now());
  const alarms = w.alarms.length;
  for (let i = 0; i < 3; i++) expect(await deliver(w, "push", { ref: "refs/heads/main", repository: { full_name: ENV.config.repo.name } }, false)).toBe(401);
  expect(w.alarms.length).toBe(alarms); // refused deliveries set no alarm
  expect(await deliver(w, "pull_request", { pull_request: { number: pr, head: { sha: w.ticket(t).head_sha } }, repository: { full_name: ENV.config.repo.name } })).toBe(200);
  expect(w.ticket(t).observe_due).toBeGreaterThan(w.clock.now() + S);
  expect(w.alarms.at(-1)).toBe(w.clock.now());
  const before = w.github.count("observePr");
  await w.alarm();
  expect(w.github.count("observePr")).toBe(before + 1);
});

test("a push to main brings main's reading forward to the next alarm", async () => {
  const [w] = await inCi();
  const reads = w.github.count("observeMain");
  w.clock.advance(S);
  await w.alarm();
  expect(w.github.count("observeMain")).toBe(reads); // within the sweep: not read
  expect(await deliver(w, "push", { ref: `refs/heads/${ENV.config.repo.main}`, repository: { full_name: ENV.config.repo.name } })).toBe(200);
  expect(w.alarms.at(-1)).toBe(w.clock.now());
  await w.alarm();
  expect(w.github.count("observeMain")).toBe(reads + 1);
  expect(w.alarms.at(-1)).toBeLessThanOrEqual(w.clock.now() + ALARM_MS);
});

test("an issues delivery from the alerts repo checks the alert issues at once, not at the next sweep", async () => {
  const w = await new World().start();
  await w.send("Halted", { reason: "baseline", note: null });
  await w.alarm(); // the alert issue is opened
  await w.alarm(); // and checked while still open: the next check waits a sweep
  const f = Object.values(w.state.faults)[0]!;
  w.alerts.issues.get("ALERT: halted factory")!.open = false;
  await w.alarm();
  expect(w.state.faults[f.id]!.acked_seq).toBeNull(); // within the sweep: not checked
  expect(await deliver(w, "issues", { action: "closed", issue: { number: f.issue_number }, repository: { full_name: ENV.config.alerts.repo } })).toBe(200);
  await w.alarm();
  expect(w.state.faults[f.id]!.acked_seq).not.toBeNull();
});
