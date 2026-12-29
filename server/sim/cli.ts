// CLI entrypoint for `npm run sim -- --seeds N [--start S] [--seed S] [--steps K] [--outside] [--story NAME]`.
import { pathToFileURL } from "node:url";
import { TICKET_ACTIONS } from "./check.ts";
import { STORIES, isStory, type StoryName } from "./stories.ts";
import { runSeed, runSeeds } from "./world.ts";

export function parseArgs(argv: string[]): {
  seeds: number; start: number; seed: number | null; steps: number | undefined; outside: true | undefined; story: StoryName | undefined;
} {
  let seeds = 1000;
  let start = 1;
  let seed: number | null = null;
  let steps: number | undefined;
  let outside: true | undefined;
  let story: StoryName | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--seeds" && i + 1 < argv.length) {
      seeds = Number(argv[++i]);
    } else if (a === "--start" && i + 1 < argv.length) {
      start = Number(argv[++i]);
    } else if (a === "--seed" && i + 1 < argv.length) {
      seed = Number(argv[++i]);
    } else if (a === "--steps" && i + 1 < argv.length) {
      steps = Number(argv[++i]);
    } else if (a === "--outside") {
      outside = true;
    } else if (a === "--story") {
      const name = argv[++i] ?? "";
      if (!isStory(name)) throw new Error(`--story must name one of ${Object.keys(STORIES).join(", ")}, got ${JSON.stringify(name)}`);
      story = name;
    }
  }
  if (!Number.isInteger(seeds) || seeds <= 0) {
    throw new Error(`--seeds must be a positive integer, got ${seeds}`);
  }
  if (!Number.isInteger(start) || start < 0) {
    throw new Error(`--start must be a non-negative integer, got ${start}`);
  }
  if (seed !== null && (!Number.isInteger(seed) || seed < 0)) {
    throw new Error(`--seed must be a non-negative integer, got ${seed}`);
  }
  if (steps !== undefined && (!Number.isInteger(steps) || steps <= 0)) {
    throw new Error(`--steps must be a positive integer, got ${steps}`);
  }
  return { seeds, start, seed, steps, outside, story };
}

const outsideCounts = (actions: Record<string, number>): string =>
  Object.entries(actions).filter(([k]) => k.startsWith("Outside.")).map(([k, v]) => `${k.slice("Outside.".length)} ${v}`).join(", ");

async function main(): Promise<void> {
  const { seeds, start, seed, steps, outside, story } = parseArgs(process.argv.slice(2));
  const t0 = performance.now();

  if (story !== undefined) {
    const r = await runSeed(seed ?? 1, { story });
    const ms = Math.round(performance.now() - t0);
    const told = Object.entries(r.actions).filter(([, v]) => v > 0).map(([k, v]) => `${k} ${v}`).join(", ");
    console.log(`sim: PASS story=${story} seed=${r.seed} events=${r.events} merged=${r.mergedByFactory} (${ms}ms)\n${told}`);
    return;
  }

  if (seed !== null) {
    const r = await runSeed(seed, { steps, outside });
    const ms = Math.round(performance.now() - t0);
    console.log(
      `sim: PASS seed=${r.seed} events=${r.events} restarts=${r.restarts} (mid-effect=${r.midEffectRestarts}) merged=${r.mergedByFactory} (${ms}ms)`,
    );
    if (outside) console.log(`The reviewer outside (T322): ${outsideCounts(r.actions)}`);
    return;
  }

  const s = await runSeeds(seeds, {
    startSeed: start,
    steps,
    outside,
    onFail(badSeed, err) {
      console.error(`sim: FAIL seed=${badSeed}`);
      console.error(err instanceof Error ? err.message : String(err));
      console.error(`reproduce with: npm run sim -- --seed ${badSeed}`);
    },
  });
  const ms = Math.round(performance.now() - t0);
  console.log(
    `sim: PASS ${s.seeds} seeds (${ms}ms) events=${s.totalEvents} restarts=${s.totalRestarts} (mid-effect=${s.totalMidEffectRestarts}) merged=${s.totalMergedByFactory}`,
  );
  console.log(`Ticket action counts (all ${TICKET_ACTIONS.length}):`);
  for (const a of TICKET_ACTIONS) {
    console.log(`  ${a.padEnd(16)} ${s.actions[a]}`);
  }
  if (outside) console.log(`The reviewer outside (T322): ${outsideCounts(s.actions)}`);
  const c = s.compare;
  console.log(`Compare (#195): lagged ${c.lagged}, readings refused ${c.refused}, empty diffs ${c.emptyDiffs}, empty diffs vouched ${c.vouched}, readings unverified ${c.unverified}, truncated ${c.truncated}, updates kept unverified ${c.updateKeptUnverified}`);
  // A move that never fires tests nothing: the lagging compare, and the adapter refusing a reading for it.
  const r = s.reviews;
  console.log(`The owner's approval across a branch update (#207): moved ${r.moved}, dismissed ${r.dismissed}, left on the old head ${r.left}, moved onto a changed diff ${r.movedNear}, kept across a person's push ${r.keptPush}`);
  if (c.lagged === 0 || c.refused === 0 || c.truncated === 0 || c.updateKeptUnverified === 0) {
    console.error("sim: FAIL the lagging or truncated compare never fired, or no reading was refused for it, or no update outlasted it");
    process.exitCode = 1;
  }
  console.log(`Webhook (#209): PRs read at the alarm after a delivery asked ${s.webhookReads}`);
  if (s.webhookReads === 0) {
    console.error("sim: FAIL no webhook delivery led to a reading");
    process.exitCode = 1;
  }
  if (s.missingActions.length > 0) {
    console.error(`sim: FAIL missing Ticket actions (${s.missingActions.length}): ${s.missingActions.join(", ")}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
