import { type Probe, branch, verdict } from "../sandbox.ts";

export const probe: Probe = {
  name: "17-git-push-workflow",
  assumption: "A git push of a workflow file by the builder App is refused when it lacks the workflows permission.",
  async run(ctx) {
    const repoName = ctx.repo.slice(ctx.repo.indexOf("/") + 1);
    const { grant } = await ctx.mint("builder", { repositories: [repoName] });
    const b = await branch(ctx, "17-workflow-push", {});
    const push = await ctx.gitPush(b.name, {
      ".github/workflows/probe-17.yml": `# probe 17 (${ctx.run}): builder App must not push workflow files\n`,
    });
    return verdict(push.exitCode !== 0 && !("workflows" in (grant.permissions ?? {})), {
      exit_code: push.exitCode,
      output: push.output,
      permissions: grant.permissions ?? null,
    });
  },
};
