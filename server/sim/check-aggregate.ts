// Verifies the 1,000-seed simulation aggregate assertions across the four 250-seed chunk
// summaries written when SIM_SUMMARY_DIR is set (used by scripts/test.sh and CI's aggregate
// `test` job, #248).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TICKET_ACTIONS } from "./check.ts";
import type { Summary } from "./sim-chunk.ts";

const dir = process.argv[2];
if (!dir) {
  console.error("usage: node server/sim/check-aggregate.ts <summary-dir>");
  process.exit(1);
}

const STARTS = [1, 251, 501, 751] as const;
const fired = new Map<string, number>();
const compare = { lagged: 0, refused: 0, emptyDiffs: 0, vouched: 0, unverified: 0, truncated: 0, updateKeptUnverified: 0 };
const reviews = { moved: 0, dismissed: 0, left: 0, movedNear: 0, keptPush: 0 };
let seeds = 0;
let webhookReads = 0;

for (const start of STARTS) {
  const summary = JSON.parse(readFileSync(join(dir, `sim-${start}.json`), "utf8")) as Summary;
  for (const [a, n] of Object.entries(summary.actions)) fired.set(a, (fired.get(a) ?? 0) + n);
  for (const k of Object.keys(compare) as (keyof typeof compare)[]) compare[k] += summary.compare[k];
  webhookReads += summary.webhookReads;
  for (const k of Object.keys(reviews) as (keyof typeof reviews)[]) reviews[k] += summary.reviews[k];
  seeds += summary.seeds;
}

const failures: string[] = [];
if (seeds !== 1000) failures.push(`expected 1000 seeds, got ${seeds}`);
for (const a of TICKET_ACTIONS) {
  if ((fired.get(a) ?? 0) <= 0) failures.push(`Ticket action ${a} fired 0 times`);
}
for (const [k, n] of Object.entries(compare)) {
  if (n <= 0) failures.push(`compare ${k} counted 0 times`);
}
if (webhookReads <= 0) failures.push("webhookReads counted 0 times");
for (const [k, n] of Object.entries(reviews)) {
  if (n <= 0) failures.push(`the approval ${k} 0 times`);
}

if (failures.length > 0) {
  for (const f of failures) console.error(`sim aggregate check failed: ${f}`);
  process.exit(1);
}
console.log(`sim aggregate ok: ${seeds} seeds, ${TICKET_ACTIONS.length}/${TICKET_ACTIONS.length} Ticket actions, webhookReads=${webhookReads}`);
