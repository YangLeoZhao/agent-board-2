import { must } from "../github.ts";
import { type Probe, answer, mainSha, verdict } from "../sandbox.ts";

export const probe: Probe = {
  name: "12-token-scope",
  assumption: "An installation token can be limited to one repository and to read-only.",
  async run(ctx) {
    const name = ctx.repo.split("/")[1] ?? ctx.repo;
    const scoped = await ctx.mint("builder", { repositories: [name], permissions: { contents: "read" } });
    const read = await scoped.rest.getRepo();
    const branch = `probe/${ctx.run}/12`;
    const write = await scoped.rest.createBranch(branch, await mainSha(ctx));
    if (write.status === 201) ctx.defer(async () => must(await ctx.builder.deleteBranch(branch), 204, 422));
    const permissions: Record<string, string> = scoped.grant.permissions ?? {};
    const repositories: string[] = (scoped.grant.repositories ?? []).map((r: { full_name: string }) => r.full_name);
    return verdict(
      repositories.length === 1 &&
        repositories[0] === ctx.repo &&
        Object.keys(permissions).length > 0 &&
        Object.values(permissions).every((level) => level === "read") &&
        read.status === 200 &&
        write.status !== 201,
      { permissions, repositories, read: answer(read), write: answer(write) },
    );
  },
};
