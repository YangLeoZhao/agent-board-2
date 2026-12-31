// Verifies the 1,000-seed simulation aggregate assertions across the four 250-seed chunk
// summaries written when SIM_SUMMARY_DIR is set (used by scripts/test.sh and CI's aggregate
// `test` job, #248).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { countProblems, readFloor, readReports } from "../../scripts/test-count.ts";
import { DOOR_ACTIONS, HALT_ACTIONS, OUTSIDE_ACTIONS, TICKET_ACTIONS } from "./check.ts";
import { RARE, STORIES } from "./stories.ts";

const STARTS = [1, 251, 501, 751] as const;
const DEFAULT_CHUNK_SEEDS = 250;
const COMPARE_KEYS = [
  "lagged",
  "refused",
  "emptyDiffs",
  "vouched",
  "unverified",
  "truncated",
  "updateKeptUnverified",
] as const;
const REVIEW_KEYS = ["moved", "dismissed", "left", "movedNear", "keptPush"] as const;

export type AggregateResult =
  | {
    readonly ok: true;
    readonly seeds: number;
    readonly actions: number;
    readonly webhookReads: number;
    readonly unseen: readonly string[]; // the rare actions (stories.ts RARE) that only the stories fired
  }
  | { readonly ok: false; readonly failures: readonly string[] };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function readCount(obj: Record<string, unknown>, key: string, label: string, failures: string[]): number | null {
  const v = obj[key];
  if (typeof v !== "number" || !Number.isFinite(v) || !Number.isInteger(v) || v < 0) {
    failures.push(`${label}.${key} must be a finite non-negative integer, got ${String(v)}`);
    return null;
  }
  return v;
}

export function parseExpectedChunkSeeds(raw: string | undefined = process.env["SIM_CHUNK_SEEDS"]): number {
  if (raw === undefined || raw === "") return DEFAULT_CHUNK_SEEDS;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`SIM_CHUNK_SEEDS must be an integer in 1..${DEFAULT_CHUNK_SEEDS}, got ${JSON.stringify(raw)}`);
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > DEFAULT_CHUNK_SEEDS) {
    throw new Error(`SIM_CHUNK_SEEDS must be an integer in 1..${DEFAULT_CHUNK_SEEDS}, got ${raw}`);
  }
  return n;
}

export function checkAggregate(dir: string, expectedChunkSeeds: number = parseExpectedChunkSeeds()): AggregateResult {
  const fired = new Map<string, number>(); // what the seeds fired
  const told = new Map<string, number>(); // what the stories fired, in the first chunk
  const compare: Record<(typeof COMPARE_KEYS)[number], number> = {
    lagged: 0,
    refused: 0,
    emptyDiffs: 0,
    vouched: 0,
    unverified: 0,
    truncated: 0,
    updateKeptUnverified: 0,
  };
  const reviews: Record<(typeof REVIEW_KEYS)[number], number> = {
    moved: 0,
    dismissed: 0,
    left: 0,
    movedNear: 0,
    keptPush: 0,
  };
  const failures: string[] = [];
  let seeds = 0;
  let webhookReads = 0;

  for (const start of STARTS) {
    const file = `sim-${start}.json`;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(join(dir, file), "utf8"));
    } catch (e) {
      failures.push(`${file} unreadable or invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    if (!isPlainObject(raw)) {
      failures.push(`${file} must be a JSON object`);
      continue;
    }

    const s = readCount(raw, "seeds", file, failures);
    if (s !== null) {
      if (s !== expectedChunkSeeds) failures.push(`${file}.seeds expected ${expectedChunkSeeds}, got ${s}`);
      seeds += s;
    }

    const w = readCount(raw, "webhookReads", file, failures);
    if (w !== null) webhookReads += w;

    if (!isPlainObject(raw.actions)) {
      failures.push(`${file}.actions must be an object`);
    } else {
      for (const a of Object.keys(raw.actions)) {
        const n = readCount(raw.actions, a, `${file}.actions`, failures);
        if (n !== null) fired.set(a, (fired.get(a) ?? 0) + n);
      }
    }

    // The first chunk tells every story (sim-chunk.ts addStories), beside its seeds: the floors of the rare cases rest on them.
    if (start === STARTS[0]) {
      if (!isPlainObject(raw.told)) {
        failures.push(`${file}.told must be an object`);
      } else {
        for (const a of Object.keys(raw.told)) {
          const n = readCount(raw.told, a, `${file}.told`, failures);
          if (n !== null) told.set(a, n);
        }
        for (const name of Object.keys(STORIES)) if (!((told.get(`Story.${name}`) ?? 0) > 0)) failures.push(`${file} did not tell the story ${name}`);
      }
    }

    if (!isPlainObject(raw.compare)) {
      failures.push(`${file}.compare must be an object`);
    } else {
      for (const k of COMPARE_KEYS) {
        const n = readCount(raw.compare, k, `${file}.compare`, failures);
        if (n !== null) compare[k] += n;
      }
    }

    if (!isPlainObject(raw.reviews)) {
      failures.push(`${file}.reviews must be an object`);
    } else {
      for (const k of REVIEW_KEYS) {
        const n = readCount(raw.reviews, k, `${file}.reviews`, failures);
        if (n !== null) reviews[k] += n;
      }
    }
  }

  const expectedTotal = expectedChunkSeeds * STARTS.length;
  if (seeds !== expectedTotal) failures.push(`expected ${expectedTotal} seeds, got ${seeds}`);
  // The floor of a rare action rests on the stories alone, every other on the seeds alone.
  const rare: ReadonlySet<string> = new Set(RARE);
  const unseen: string[] = [];
  for (const a of [...TICKET_ACTIONS, ...DOOR_ACTIONS, ...OUTSIDE_ACTIONS, ...HALT_ACTIONS]) {
    const name = (TICKET_ACTIONS as readonly string[]).includes(a) ? `Ticket action ${a}` : a;
    const seen = (fired.get(a) ?? 0) > 0;
    if (rare.has(a)) {
      if (!((told.get(a) ?? 0) > 0)) failures.push(`${name} fired 0 times in the stories`);
      if (!seen) unseen.push(a);
    } else if (!seen) {
      failures.push(`${name} fired 0 times in the seeds`);
    }
  }
  for (const k of COMPARE_KEYS) {
    if (!(compare[k] > 0)) failures.push(`compare ${k} counted 0 times`);
  }
  if (!(webhookReads > 0)) failures.push("webhookReads counted 0 times");
  for (const k of REVIEW_KEYS) {
    if (!(reviews[k] > 0)) failures.push(`the approval ${k} 0 times`);
  }

  if (failures.length > 0) return { ok: false, failures };
  return { ok: true, seeds, actions: TICKET_ACTIONS.length, webhookReads, unseen };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("usage: node server/sim/check-aggregate.ts <summary-dir>");
    process.exit(1);
  }
  if (process.env["GITHUB_ACTIONS"] === "true") {
    const floor = readFloor();
    const { ran, problems } = countProblems(readReports(dir), floor);
    for (const p of problems) console.error(`tests: ${p}`);
    if (problems.length > 0) process.exit(1);
    console.log(`tests: ${ran} ran (floor: ${floor})`);
  }
  const result = checkAggregate(dir);
  if (!result.ok) {
    for (const f of result.failures) console.error(`sim aggregate check failed: ${f}`);
    process.exit(1);
  }
  for (const a of result.unseen) console.log(`sim aggregate: only the stories fired ${a}`);
  console.log(
    `sim aggregate ok: ${result.seeds} seeds, ${result.actions}/${result.actions} Ticket actions, webhookReads=${result.webhookReads}`,
  );
}
