import { diffFingerprint } from "../../../server/github/fingerprint.ts";
import { must } from "../github.ts";
import { type Probe, branch, land, readText, verdict, write } from "../sandbox.ts";

const PATH = "probes/probe-10.txt";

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
    const compare = async () => must(await ctx.builder.compare("main", b.name), 200).body;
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
    return verdict(fp[0] !== null && fp[0] === fp[1] && fp[1] !== fp[2], {
      updated_head: update.body.sha,
      before: fp[0],
      after_update: fp[1],
      after_near_edit: afterNear,
      near_edit_keeps_fingerprint: afterNear === fp[1],
      near_edit_head: nearUpdate.body.sha,
      after_change: fp[2],
    });
  },
};
