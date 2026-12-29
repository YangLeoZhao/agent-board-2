import { describe, expect, it } from "vitest";
import { FAILURE, sim, withPlanted } from "./plants-harness.ts";
import { addStories } from "./sim-chunk.ts";
import { STORIES, type StoryName } from "./stories.ts";
import { runSeed } from "./world.ts";

// What each story is for.
const TOLD: Record<StoryName, readonly string[]> = {
  "review-leak": ["ReviewLeak"],
  "ci-again": ["Baseline", "CiAgain", "CiRetry", "CiBlame"],
  outside: ["Outside.refused", "Outside.changes", "Outside.gone", "Outside.approve", "Outside.again", "ReviewChanges"],
};

describe("stories", () => {
  for (const story of Object.keys(STORIES) as StoryName[]) {
    it(`${story} fires what it is for on fixed seeds`, async () => {
      for (const seed of [1, 2, 3, 7, 8, 20]) {
        const actions = (await runSeed(seed, { story })).actions as Record<string, number>;
        expect(TOLD[story].filter((a) => !((actions[a] ?? 0) > 0)), `seed ${seed}`).toEqual([]);
      }
    });
  }

  it("are added to a chunk's actions, and nothing else of it changes", async () => {
    const chunk = {
      seeds: 7,
      webhookReads: 3,
      actions: { ReviewLeak: 2, Approve: 5 },
      compare: { lagged: 1, refused: 0, emptyDiffs: 0, vouched: 0, unverified: 0, truncated: 0, updateKeptUnverified: 0 },
      reviews: { moved: 1, dismissed: 0, left: 0, movedNear: 0, keptPush: 0 },
    };
    const before = structuredClone(chunk);
    const { actions, ...rest } = await addStories(chunk);
    const { actions: _, ...others } = before;
    expect(chunk).toEqual(before);
    expect(rest).toEqual(others);
    const want: Record<string, number> = { ...before.actions };
    for (const story of Object.keys(STORIES) as StoryName[]) {
      want[`Story.${story}`] = 1;
      for (const [k, v] of Object.entries((await runSeed(1, { story })).actions)) want[k] = (want[k] ?? 0) + v;
    }
    expect(actions).toEqual(want);
  });
});

type Changes = Parameters<typeof withPlanted>[0];

const caughtBy = (changes: Changes, args: string[], invariant: RegExp) =>
  withPlanted(changes, async (dir) => {
    const stderr = await sim(dir, ...args);
    expect(FAILURE.exec(stderr)?.[3], stderr).toMatch(invariant);
  });

const followed = ["core/step.ts", [['const action = verdict === "approve" ?', 'const action = verdict === "approve" || j.seat !== "claude" ?']]] as const;

describe.concurrent("merge rules broken on purpose", () => {
  const outside = ["--story", "outside"];

  it("the outside seat's changes followed as an approval", async () => {
    await caughtBy([followed], outside, /^SeatsMerge$/);
  }, 300_000);

  it("the outside seat's changes followed as an approval, and written so on its job", async () => {
    const written = ['usage: null, outcome: verdict };', 'usage: null, outcome: "approve" };'] as const;
    await caughtBy([["core/step.ts", [...followed[1], written]]], outside, /^SeatsMerge$/);
  }, 300_000);

  it("the outside seat's approval kept over a rebuild", async () => {
    const kept = ['ownerOk: false, yes: [], pinned: false,\n    ...EndJob("ci"),', 'ownerOk: false, yes: s.yes.filter((r) => r !== "claude"), pinned: false,\n    ...EndJob("ci"),'] as const;
    await caughtBy([["core/ticket.ts", [kept]]], outside, /^SeatsMerge$/);
  }, 300_000);

  it("a verdict on an old head taken by step", async () => {
    await caughtBy([["core/step.ts", [[" && head === t.head_sha && head === j.listed_head);", ");"]]]], outside, /^(SeatAnswer|SeatsMerge)$/);
  }, 300_000);

  it("a review given to the runner that built the head", async () => {
    await caughtBy([["core/step.ts", [['job.seat === "claude" && t.built_by === r.id;', "false;"]]]], ["--seeds", "20"], /^OwnWork$/);
  }, 300_000);

  it("a review of an updated head given to the runner that built its predecessor", async () => {
    await caughtBy([["core/step.ts", [
      ["export function mayTake(", "const updatedHeads = new Set<Sha>();\nexport function mayTake("],
      ["&& !ownWork(r, job, t);", "&& (!ownWork(r, job, t) || (t.head_sha !== null && updatedHeads.has(t.head_sha)));"],
      ['"lane" | "built_by">): boolean {', '"lane" | "built_by" | "head_sha">): boolean {'],
      ['case "BranchAnswered": {\n      const t0 = c.ticket(e.payload.ticket);',
        'case "BranchAnswered": {\n      const t0 = c.ticket(e.payload.ticket);\n      if (e.payload.outcome === "updated" && e.payload.sha !== null && e.payload.sha !== t0.head_sha) updatedHeads.add(e.payload.sha);'],
    ]]], ["--seeds", "20"], /^OwnWork$/);
  }, 300_000);
});
