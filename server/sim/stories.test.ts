import { describe, expect, it } from "vitest";
import { parseArgs } from "./cli.ts";
import { FAILURE, sim, withPlanted } from "./plants-harness.ts";
import { addStories, type Summary } from "./sim-chunk.ts";
import { RARE, STORIES, type StoryName } from "./stories.ts";
import { runSeed } from "./world.ts";

// T399: each story fires what it is for, whatever the seed's draws.
const FOR: Record<StoryName, readonly string[]> = {
  "review-leak": ["ReviewLeak"],
  "ci-again": ["Baseline", "CiAgain", "CiRetry", "CiBlame"],
  outside: [...["approve", "changes", "gone", "refused", "again"].map((k) => `Outside.${k}`), "ReviewChanges"],
  "lost-update": ["UpdateError", "OtherPush"],
  "handed-over": ["Halt.handedOver", "MergeOk"],
};
const SEEDS = [1, 2, 3, 7, 8, 20];
const NAMES = Object.keys(STORIES) as StoryName[];

describe("stories", () => {
  for (const name of NAMES) {
    it(`tells ${name} on seeds ${SEEDS.join(", ")}: ${FOR[name].join(", ")}`, async () => {
      for (const seed of SEEDS) {
        const { actions } = await runSeed(seed, { story: name });
        const counts = actions as Record<string, number>;
        expect(FOR[name].filter((a) => !((counts[a] ?? 0) > 0)), `seed ${seed}`).toEqual([]);
      }
    });
  }

  it("is told by name from the command line, and any other name is refused with the stories' names", () => {
    expect(parseArgs(["--story", "ci-again"]).story).toBe("ci-again");
    expect(() => parseArgs(["--story", "nope"])).toThrow(/--story must name one of review-leak, ci-again, outside, lost-update, handed-over/);
    expect(() => parseArgs(["--story"])).toThrow(/--story/);
  });

  it("puts what the stories fired beside a chunk's actions as told, and Story.<name>: 1 for each, and changes nothing else", async () => {
    const chunk: Summary = {
      seeds: 7,
      webhookReads: 3,
      actions: { Approve: 5, ReviewLeak: 0, Other: 2 },
      compare: { lagged: 1, refused: 2, emptyDiffs: 3, vouched: 4, unverified: 5, truncated: 6, updateKeptUnverified: 7 },
      reviews: { moved: 1, dismissed: 2, left: 3, movedNear: 4, keptPush: 5 },
    };
    const want: Record<string, number> = {};
    for (const name of NAMES) {
      for (const [k, v] of Object.entries((await runSeed(1, { story: name })).actions)) want[k] = (want[k] ?? 0) + v;
      want[`Story.${name}`] = 1;
    }
    const { told, ...rest } = await addStories(chunk);
    expect(told).toEqual(want);
    expect(rest).toEqual(chunk);
    expect(chunk.actions).toEqual({ Approve: 5, ReviewLeak: 0, Other: 2 });
    expect(chunk).not.toHaveProperty("told");
  });

  // T424: the floors of the rare actions rest on the stories alone, so each must be one a story is for.
  it("has a story for every rare action", () => {
    const told = new Set(Object.values(FOR).flat());
    expect(RARE.filter((a) => !told.has(a))).toEqual([]);
  });
});

// Rules broken on purpose, in a copy of the tree, each caught by the check named: by the story that is about it, or by the
// plain seeds 1 to 20.
type Edits = readonly (readonly [from: string, to: string])[];
const FOLLOWED: Edits = [["verdictFollows(c, t.id, j, verdict, result.findings);", 'verdictFollows(c, t.id, j, "approve", result.findings);']];
const PLANTED: readonly (readonly [name: string, file: string, edits: Edits, args: readonly string[], caught: RegExp])[] = [
  ["the outside seat's changes followed as an approval", "core/step.ts", FOLLOWED, ["--story", "outside"], /^SeatsMerge/],
  ["the outside seat's changes followed as an approval, and written so on its job", "core/step.ts",
    [...FOLLOWED, ["sha: head, verdict, findings: findings.map", 'sha: head, verdict: "approve" as const, findings: findings.map'], ["outcome: verdict };", 'outcome: "approve" };']],
    ["--story", "outside"], /^SeatsMerge/],
  ["the outside seat's approval kept over a rebuild", "core/ticket.ts",
    [["ownerOk: false, yes: [], pinned: false,\n", 'ownerOk: false, yes: s.yes.filter((r) => r === "instinct"), pinned: false,\n']], ["--story", "outside"], /^SeatsMerge/],
  ["a verdict on an old head taken by step", "core/step.ts",
    [["need(j.state === \"queued\" && t.rev_fresh.includes(j.seat!) && head === t.head_sha && head === j.listed_head);", "need(j.state === \"queued\" && t.rev_fresh.includes(j.seat!));"]],
    ["--story", "outside"], /^(SeatAnswer|SeatsMerge)/],
  ["a review given to the runner that built the head", "core/step.ts",
    [['job.seat === "claude" && t.built_by === r.id;', 'job.seat === "claude" && t.built_by === -1;']], ["--seeds", "20"], /^OwnWork/],
  ["a review given to the runner that built the head, only after a branch update", "core/step.ts",
    [["const built_by = merged ? t.built_by : runner", "const built_by = merged ? null : runner"]], ["--seeds", "20"], /^OwnWork/],
  // T425: the owner's resume unless main is red.
  ["the owner's halt over a red main ended, not handed over", "core/halt.ts",
    [['reason: s.red ? "baseline" : "none"', 'reason: "none"']], ["--story", "handed-over"], /^UnlessRed/],
  ["the red main's halt ended by a resume unless main is red", "core/halt.ts",
    [['if (s.reason !== "owner") return null;', 'if (s.reason === "none") return null;']], ["--story", "handed-over"], /^UnlessRed/],
  ["a halt handed over never ended by the factory", "server/resume.ts",
    [["if (Go(haltOf(f)) === null) return;",
      "if (Go(haltOf(f)) === null || x.db.exec(\"SELECT 1 FROM events WHERE seq = ? AND kind = 'Resumed'\", [f.halt_seq]).length > 0) return;"]],
    ["--story", "handed-over"], /^GreenEnds/],
];

describe.concurrent("rules broken on purpose", () => {
  for (const [name, file, edits, args, caught] of PLANTED) {
    it(`catches ${name} (${args.join(" ")})`, async () => {
      const stderr = await withPlanted([[file, edits]], (dir) => sim(dir, ...args));
      const m = FAILURE.exec(stderr);
      expect(m === null ? stderr : `${m[3]}: ${m[4]}`).toMatch(caught);
    });
  }
});
