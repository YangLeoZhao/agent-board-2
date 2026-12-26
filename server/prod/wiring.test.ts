// The deployed Worker's wiring, from the rows of the database to the comment sent to GitHub: each review's
// findings are read from its own job and posted on the ticket's own pull request, titled by the seat that wrote them.
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
import type { R2Like } from "../export.ts";
import type { OwnerAuth } from "../owner.ts";
import { credentialHash, World } from "../test/world.ts";
import type { Bindings } from "./bindings.ts";
import { wiring } from "./wiring.ts";

// Text files only the Worker's bundler reads; `wiring` takes the texts as an argument.
vi.mock("../../prompts/build.md", () => ({ default: "" }));
vi.mock("../../prompts/review.md", () => ({ default: "" }));
vi.mock("../schema.sql", () => ({ default: "" }));

const ROOT = new URL("../../", import.meta.url);
const CONFIG = readFileSync(new URL("factory.deploy.json", ROOT), "utf8");
const { privateKey: PEM } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const app = (id: string) => ({ appId: id, installationId: `${id}0`, key: () => Promise.resolve(PEM) });
const BINDINGS: Bindings = {
  builder: app("1"), reviewer: app("2"), botLogin: "factory-reviewer[bot]",
  webhookSecret: () => Promise.resolve("fake-webhook-secret"), owner: {} as OwnerAuth, commit: null, exports: {} as R2Like,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

// GitHub, answered here: nothing leaves the machine. The path and body of each comment posted are kept.
function fakeGitHub(): { path: string; body: string }[] {
  const posted: { path: string; body: string }[] = [];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (path.endsWith("/access_tokens")) return json(201, { token: "fake-installation-token", expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    if (method === "GET") return json(200, []);
    if (path.endsWith("/comments")) posted.push({ path, body: (JSON.parse(String(init?.body)) as { body: string }).body });
    return json(201, {});
  });
  return posted;
}

test("the production wiring posts each seat's findings, under its own title, on the ticket's own pull request", async () => {
  const w = await new World().start(1);
  expect((await w.send("RunnerRegistered", { name: "instinct", token_hash: credentialHash(9), can: ["review:instinct"] })).rejected).toBeNull();
  expect((await w.send("SeatsSet", { seats: ["claude", "instinct"] })).rejected).toBeNull();
  const t = await w.create();
  await w.approve(t);
  await w.lease(t);
  await w.push(t);
  await w.ciPass(t);
  const seat = (s: string) => Object.values(w.state.jobs).find((j) => j.ticket_id === t && j.seat === s && j.kind === "review")!.id;
  const [own, outside] = [seat("claude"), seat("instinct")];
  const key = Object.values(w.state.runners).find((r) => r.name === "instinct")!.id;
  const head = w.ticket(t).head_sha!;
  const diff = [{ path: "a.ts", lines: [1] }];

  const seatFinding = "the seat outside's finding";
  expect((await w.send("SeatReported", {
    runner: key, job: outside, head, verdict: "approve", findings: [{ path: "a.ts", line: 1, text: seatFinding }], diff,
  }, `runner:${key}`)).rejected).toBeNull();

  const ownFinding = "the factory's own finding";
  await w.lease(t);
  const j = w.state.jobs[own]!;
  expect((await w.send("JobReported", {
    job: own, token: j.token!, runner: j.runner_id!, observation: null, diff,
    result: { sha: head, verdict: "changes", findings: [{ path: "a.ts", line: 1, text: ownFinding }], failed_step: null, note: null, usage: null, leak: false },
  }, `runner:${j.runner_id}`)).rejected).toBeNull();

  const pr = w.ticket(t).pr_number!;
  expect(pr).not.toBe(t);
  const posted = fakeGitHub();
  const github = wiring(BINDINGS, w.db, { config: CONFIG, build: "", review: "", schema: "" }).github;
  for (const review_job of [own, outside]) await github.postStatus({ ticket: t, sha: head, phase: "build", review_job });

  expect(posted.map((p) => p.path)).toEqual([0, 1].map(() => `/repos/YangLeoZhao/agent-board-2/issues/${pr}/comments`));
  const [first, second] = posted.map((p) => p.body) as [string, string];
  expect(first).toContain(`Factory review (job #${own})`);
  expect(first).toContain(ownFinding);
  expect(first).not.toContain(seatFinding);
  expect(second).toContain(`Review by the outside seat instinct (job #${outside})`);
  expect(second).toContain(seatFinding);
  expect(second).not.toContain(ownFinding);
});
