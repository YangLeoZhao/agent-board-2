// Runs a 250-seed simulation chunk as two 125-seed worker threads side by side so each
// CI shard (2 vCPUs) finishes its chunk in ~38 s (#248). Writes its JSON summary when
// SIM_SUMMARY_DIR is set so check-aggregate.ts can verify the 1,000-seed totals.
import { mkdirSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { expect, it } from "vitest";
import { STORIES, type StoryName } from "./stories.ts";
import { runSeed, type runSeeds } from "./world.ts";

export interface Summary {
  readonly seeds: number;
  readonly webhookReads: number;
  readonly actions: Record<string, number>;
  readonly compare: Awaited<ReturnType<typeof runSeeds>>["compare"];
  readonly reviews: Awaited<ReturnType<typeof runSeeds>>["reviews"];
  // What the stories fired, in the first chunk only (addStories): `actions` is what the seeds fired, and nothing else.
  readonly told?: Record<string, number>;
}

const WORKER = new URL("./chunk-worker.ts", import.meta.url);
const DEFAULT_CHUNK = 250;
const CHUNK_TIMEOUT_MS = 540_000;

export function chunkSeeds(env: Record<string, string | undefined> = process.env): number {
  const raw = env["SIM_CHUNK_SEEDS"];
  if (raw === undefined || raw === "") return DEFAULT_CHUNK;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`SIM_CHUNK_SEEDS must be an integer in 1..${DEFAULT_CHUNK}, got ${JSON.stringify(raw)}`);
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > DEFAULT_CHUNK) {
    throw new Error(`SIM_CHUNK_SEEDS must be an integer in 1..${DEFAULT_CHUNK}, got ${raw}`);
  }
  return n;
}

function runWorker(count: number, startSeed: number): Promise<Summary> {
  return new Promise((resolve, reject) => {
    const w = new Worker(WORKER, { workerData: { count, startSeed } });
    let settled = false;
    w.once("message", (s: Summary) => {
      settled = true;
      resolve(s);
    });
    w.once("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    w.once("exit", (code) => {
      if (!settled) {
        settled = true;
        reject(new Error(`sim worker for seed ${startSeed} exited with code ${code}`));
      }
    });
  });
}

function mergeTwo(a: Summary, b: Summary): Summary {
  const actions: Record<string, number> = { ...a.actions };
  for (const [k, v] of Object.entries(b.actions)) actions[k] = (actions[k] ?? 0) + v;
  return {
    seeds: a.seeds + b.seeds,
    webhookReads: a.webhookReads + b.webhookReads,
    actions,
    compare: {
      lagged: a.compare.lagged + b.compare.lagged,
      refused: a.compare.refused + b.compare.refused,
      emptyDiffs: a.compare.emptyDiffs + b.compare.emptyDiffs,
      vouched: a.compare.vouched + b.compare.vouched,
      unverified: a.compare.unverified + b.compare.unverified,
      truncated: a.compare.truncated + b.compare.truncated,
      updateKeptUnverified: a.compare.updateKeptUnverified + b.compare.updateKeptUnverified,
    },
    reviews: {
      moved: a.reviews.moved + b.reviews.moved,
      dismissed: a.reviews.dismissed + b.reviews.dismissed,
      left: a.reviews.left + b.reviews.left,
      movedNear: a.reviews.movedNear + b.reviews.movedNear,
      keptPush: a.reviews.keptPush + b.reviews.keptPush,
    },
  };
}

// The stories (stories.ts), each told once on seed 1: what they fired stands beside the chunk's actions as `told`, with
// `Story.<name>: 1` for each, which check-aggregate.ts asks of the first chunk. Nothing else of the chunk changes.
export async function addStories(summary: Summary): Promise<Summary> {
  const told: Record<string, number> = {};
  for (const name of Object.keys(STORIES) as StoryName[]) {
    const r = await runSeed(1, { story: name });
    for (const [k, v] of Object.entries(r.actions)) told[k] = (told[k] ?? 0) + v;
    told[`Story.${name}`] = (told[`Story.${name}`] ?? 0) + 1;
  }
  return { ...summary, told };
}

export function registerSimChunk(start: number): void {
  const chunk = chunkSeeds();
  const first = Math.ceil(chunk / 2);
  const second = chunk - first;
  it(`passes seeds ${start}-${start + chunk - 1}`, async () => {
    let summary: Summary;
    if (second === 0) {
      summary = await runWorker(first, start);
    } else {
      const [a, b] = availableParallelism() >= 2
        ? await Promise.all([runWorker(first, start), runWorker(second, start + first)])
        : [await runWorker(first, start), await runWorker(second, start + first)];
      summary = mergeTwo(a, b);
    }
    if (start === 1) summary = await addStories(summary);
    expect(summary.seeds).toBe(chunk);
    const dir = process.env["SIM_SUMMARY_DIR"];
    if (dir !== undefined && dir !== "") {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `sim-${start}.json`), JSON.stringify(summary));
    }
  }, CHUNK_TIMEOUT_MS);
}
