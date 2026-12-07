import type { Json } from "../github.ts";
import { type Probe, getPr, poll, pr, readText } from "../sandbox.ts";

// Paths around the sandbox's `owned/` rule: inside it, nested, by case, by prefix, and elsewhere.
const PATHS = [
  "owned/probe-11.txt",
  "owned/deep/probe-11.txt",
  "Owned/probe-11.txt",
  "owned-not/probe-11.txt",
  "probes/owned/probe-11.txt",
  "probes/probe-11.txt",
];

export const probe: Probe = {
  name: "11-codeowners-paths",
  // GitHub's answer is recorded for each sample path. Issue 11's matcher is tested against it.
  assumption: "The CODEOWNERS matcher agrees with GitHub on a set of sample paths.",
  async run(ctx) {
    let codeowners: { path: string; text: string } | null = null;
    for (const path of [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]) {
      const file = await readText(ctx, path, "main");
      if (file) {
        codeowners = { path, text: file.text };
        break;
      }
    }
    const owners: Record<string, { users: string[]; teams: string[] }> = {};
    for (const [i, path] of PATHS.entries()) {
      const p = await pr(ctx, `11-${i}`, { [path]: `${ctx.run}\n` });
      const asked = await poll(
        ctx.clock,
        () => getPr(ctx, p.number),
        (x: Json) => x.requested_reviewers.length + x.requested_teams.length > 0,
        // Reviewer requests are filled asynchronously; a short window can record "no owner" early.
        ctx.time.minute,
        ctx.time.pollMs,
      );
      owners[path] = {
        users: asked.value.requested_reviewers.map((u: Json) => u.login),
        teams: asked.value.requested_teams.map((t: Json) => t.slug),
      };
    }
    return { status: "answered", observed: { codeowners, owners } };
  },
};
