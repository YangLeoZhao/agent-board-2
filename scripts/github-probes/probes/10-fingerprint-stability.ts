import { diffFingerprint, EMPTY_SETTLE_MS } from "../../../server/github/fingerprint.ts";
import { type Json, must } from "../github.ts";
import { type Probe, branch, land, mainSha, poll, readText, verdict, write } from "../sandbox.ts";

const PATH = "probes/probe-10.txt";

const mergeBase = (body: Json): string | null => {
  const sha = (body as { merge_base_commit?: { sha?: unknown } }).merge_base_commit?.sha;
  return typeof sha === "string" ? sha : null;
};

const lines = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i + 1));

export const probe: Probe = {
  name: "10-fingerprint-stability",
  assumption:
    "The fingerprint is equal before and after a clean branch update, and differs after any content change.",
  async run(ctx) {
    const base = [`run ${ctx.run}`, ...lines(20, (i) => `line ${i}`)];
    await land(ctx, "10-base", { [PATH]: `${base.join("\n")}\n` });
    // The branch changes the end of the file; main then adds lines at its start, so the update is clean
    // and every hunk header's line numbers move.
    const b = await branch(ctx, "10", { [PATH]: `${base.with(19, "line 19, from the branch").join("\n")}\n` });
    // GitHub's compare can answer 200 with no files before it has caught up with a push (run 48788191511, #195).
    // Every comparison here holds the branch's change, so an empty one is read again, for up to two minutes.
    // How long each took, and what the first empty answer said besides its files, is recorded: the factory's
    // adapter refuses an empty compare until it has stayed empty for EMPTY_SETTLE_MS (server/github/fingerprint.ts).
    // #201: a lag that reaches that window fails the run, as does an empty answer naming a merge base other than
    // the one the caught-up answer names: the adapter vouches for an empty diff by that merge base's tree.
    const lag: Json[] = [];
    const compare = async (base = "main", head = b.name) => {
      const start = ctx.clock.now();
      let reads = 0;
      let missing = 0; // answers with no `files` array: not an empty diff, recorded apart
      let empty: Json = null;
      const emptyBases: (string | null)[] = []; // the merge base each empty answer names
      const bound = 2 * ctx.time.minute;
      const r = await poll(
        ctx.clock,
        async () => {
          const body = must(await ctx.builder.compare(base, head), 200).body;
          reads++;
          if (!Array.isArray(body.files)) missing++;
          else if (body.files.length === 0) emptyBases.push(mergeBase(body));
          if (Array.isArray(body.files) && body.files.length === 0 && empty === null) {
            empty = { status: body.status ?? null, ahead_by: body.ahead_by ?? null, behind_by: body.behind_by ?? null, total_commits: body.total_commits ?? null };
          }
          return body;
        },
        (body) => Array.isArray(body.files) && body.files.length > 0,
        bound,
        ctx.time.pollMs,
      );
      const waited = ctx.clock.now() - start;
      if (!r.done) throw new Error(`compare ${base}...${head} still had no files after ${waited / 1000}s and ${reads} reads`);
      // poll judges an answer before its deadline: files that came only after the bound did not come within it.
      if (waited > bound) throw new Error(`compare ${base}...${head} caught up only after ${waited / 1000}s, past the ${bound / 1000}s bound`);
      const truth = mergeBase(r.value);
      const wrong = emptyBases.filter((m) => m !== null && m !== truth).length;
      lag.push({ compare: base === "main" ? "by-name" : "by-sha", reads, waited_ms: waited, first_empty: empty, missing_files: missing, wrong_merge_base: wrong });
      return r.value;
    };
    // The factory compares main's SHA with the head's: whether that lags too, right after the push.
    await compare(await mainSha(ctx), b.head);
    const before = await compare();
    const main = [base[0], ...lines(3, (i) => `added on main ${i}`), ...base.slice(1)];
    await land(ctx, "10-main", { [PATH]: `${main.join("\n")}\n` });
    const update = must(await ctx.builder.mergeBranch(b.name, "main"), 201);
    const after = await compare();
    // Recorded, not judged: main edits line 17, two lines from the branch's change at line 19. The update is
    // still clean, but the patch's three context lines now show main's edit, so the fingerprint may move.
    const near = main.map((l) => (l === "line 17" ? "line 17, edited on main" : l));
    await land(ctx, "10-main-near", { [PATH]: `${near.join("\n")}\n` });
    const nearUpdate = must(await ctx.builder.mergeBranch(b.name, "main"), 201);
    const afterNear = diffFingerprint(await compare());
    const current = await readText(ctx, PATH, b.name);
    if (!current) throw new Error(`${PATH} is missing from ${b.name}`);
    const edited = current.text.replace("line 18\n", "line 18, changed after the update\n");
    if (edited === current.text) throw new Error(`line 18 is missing from ${PATH} on ${b.name}`);
    await write(ctx, b.name, PATH, edited);
    const changed = await compare();
    const fp = [before, after, changed].map(diffFingerprint);
    const within = lag.every((l) => (l as { waited_ms: number }).waited_ms < EMPTY_SETTLE_MS);
    const wrongBase = lag.some((l) => (l as { wrong_merge_base: number }).wrong_merge_base > 0);
    return verdict(fp[0] !== null && fp[0] === fp[1] && fp[1] !== fp[2] && within && !wrongBase, {
      updated_head: update.body.sha,
      before: fp[0],
      after_update: fp[1],
      after_near_edit: afterNear,
      near_edit_keeps_fingerprint: afterNear === fp[1],
      near_edit_head: nearUpdate.body.sha,
      after_change: fp[2],
      compare_lagged: lag.some((l) => l.reads !== 1),
      settle_window_ms: EMPTY_SETTLE_MS,
      lag_within_window: within,
      wrong_merge_base_seen: wrongBase,
      files_missing_seen: lag.some((l) => (l as { missing_files: number }).missing_files > 0),
      lag,
    });
  },
};
