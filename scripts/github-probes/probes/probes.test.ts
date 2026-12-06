import { afterEach, describe, expect, test } from "vitest";
import { fakeGitHub } from "../fake-github.ts";
import { GitHubError, client } from "../github.ts";
import { type Ctx, rest } from "../sandbox.ts";
import { probe as p03 } from "./03-merge-needs-approval.ts";

let close: (() => Promise<void>) | null = null;
afterEach(async () => {
  await close?.();
  close = null;
});

// A sandbox where PR 3 has green CI and no approval, and each App's merge call gets its own answer.
async function sandbox(merge: { reviewer: number; builder: number }) {
  const gh = await fakeGitHub((req) => {
    const { method, path } = req;
    if (method === "GET" && path.endsWith("/git/ref/heads/main")) return { status: 200, body: { object: { sha: "m0" } } };
    if (method === "POST" && path.endsWith("/git/refs")) return { status: 201, body: {} };
    if (method === "GET" && path.includes("/contents/")) return { status: 404, body: { message: "Not Found" } };
    if (method === "PUT" && path.includes("/contents/")) return { status: 201, body: { commit: { sha: "h1" } } };
    if (method === "POST" && path.endsWith("/pulls")) return { status: 201, body: { number: 3 } };
    if (method === "GET" && path.includes("/check-runs"))
      return { status: 200, body: { check_runs: [{ id: 1, status: "completed", conclusion: "success" }] } };
    if (method === "GET" && path.endsWith("/pulls/3"))
      return { status: 200, body: { state: "open", merged: false, mergeable: true, mergeable_state: "blocked" } };
    if (method === "PUT" && path.endsWith("/pulls/3/merge")) {
      const status = req.authorization === "Bearer r" ? merge.reviewer : merge.builder;
      return { status, body: { message: `answer ${status}` } };
    }
    if (method === "PATCH" || method === "DELETE") return { status: method === "PATCH" ? 200 : 204, body: {} };
    return { status: 500, body: { message: `unexpected ${method} ${path}` } };
  });
  close = gh.close;
  const ctx: Ctx = {
    repo: "o/r",
    run: "x",
    builder: rest(client(gh.url, "builder", "b", []), "o/r"),
    reviewer: rest(client(gh.url, "reviewer", "r", []), "o/r"),
    defer: () => {},
    mint: () => Promise.reject(new Error("not used")),
  };
  return { gh, ctx };
}

describe("probe 03 judges GitHub's answer to the merge calls", () => {
  test("a refusal by the branch rules passes, for both Apps", async () => {
    const { gh, ctx } = await sandbox({ reviewer: 405, builder: 405 });
    const outcome = await p03.run(ctx);
    expect(outcome.status).toBe("pass");
    expect(outcome.observed).toMatchObject({
      reviewer: { status: 405, message: "answer 405" },
      builder: { status: 405, message: "answer 405" },
      merged: false,
    });
    expect(gh.seen.filter((s) => s.path.endsWith("/merge")).map((s) => [s.authorization, s.body])).toEqual([
      ["Bearer r", { sha: "h1", merge_method: "squash" }],
      ["Bearer b", { sha: "h1", merge_method: "squash" }],
    ]);
  });

  test("a merge that goes through, for either App, fails the probe", async () => {
    for (const merge of [
      { reviewer: 200, builder: 405 },
      { reviewer: 405, builder: 200 },
    ]) {
      const { ctx } = await sandbox(merge);
      expect((await p03.run(ctx)).status).toBe("fail");
      await close?.();
      close = null;
    }
  });

  test("an answer that is not a refusal by the rules, such as a bad token, is an error", async () => {
    for (const status of [401, 403, 404, 500]) {
      for (const merge of [
        { reviewer: status, builder: 405 },
        { reviewer: 405, builder: status },
      ]) {
        const { ctx } = await sandbox(merge);
        await expect(p03.run(ctx)).rejects.toThrow(GitHubError);
        await close?.();
        close = null;
      }
    }
  });
});

