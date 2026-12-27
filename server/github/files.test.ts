import { describe, expect, test } from "vitest";
import type { GitHubResponse } from "./auth.ts";
import { fileTexts } from "./files.ts";

const SHA = "abc123";

interface Answer {
  readonly status?: number;
  readonly body?: unknown;
}

// A fake `request` answering by path; an unlisted path is a test error, not a 404.
function fake(routes: Record<string, Answer>) {
  const calls: string[] = [];
  const auth = {
    async request<T = unknown>(method: string, path: string): Promise<GitHubResponse<T>> {
      calls.push(`${method} ${path}`);
      const r = routes[path];
      if (r === undefined) throw new Error(`unrouted ${method} ${path}`);
      return { status: r.status ?? 200, headers: new Headers(), body: (r.body ?? null) as T };
    },
  };
  return { auth, calls };
}

const contents = (encodedPath: string) => `/repos/o/r/contents/${encodedPath}?ref=${SHA}`;
const COMMIT = `/repos/o/r/git/commits/${SHA}`;
const file = (text: string, extra: Record<string, unknown> = {}): Answer => {
  const bytes = Buffer.from(text, "utf8");
  // GitHub wraps base64 at 60 characters.
  const b64 = bytes.toString("base64").replace(/(.{60})/g, "$1\n");
  return { body: { type: "file", encoding: "base64", content: b64, size: bytes.length, ...extra } };
};

describe("fileTexts", () => {
  test("gives each file's text in the order asked, each path part encoded", async () => {
    const { auth, calls } = fake({
      [contents("docs/caf%C3%A9%20menu.md")]: file("crème brûlée — 日本語 🍮\n".repeat(10)),
      [contents("a%23b/c.txt")]: file("hash"),
      [contents("empty")]: file(""),
    });
    await expect(fileTexts(auth, "o/r", SHA, ["docs/café menu.md", "a#b/c.txt", "empty"])).resolves.toEqual([
      "crème brûlée — 日本語 🍮\n".repeat(10),
      "hash",
      "",
    ]);
    expect(calls).not.toContain(`GET ${COMMIT}`);
  });

  test("encodes the owner, the repository and the commit", async () => {
    const { auth, calls } = fake({ "/repos/o%20o/r%23r/contents/f?ref=a%2Fb": file("x") });
    await expect(fileTexts(auth, "o o/r#r", "a/b", ["f"])).resolves.toEqual(["x"]);
    expect(calls).toEqual(["GET /repos/o%20o/r%23r/contents/f?ref=a%2Fb"]);
  });

  test("asks nothing for no paths", async () => {
    const { auth, calls } = fake({});
    await expect(fileTexts(auth, "o/r", SHA, [])).resolves.toEqual([]);
    expect(calls).toEqual([]);
  });

  test("says missing for a 404, a directory, a link and a submodule, asking for the commit once", async () => {
    const { auth, calls } = fake({
      [contents("here")]: file("here"),
      [contents("gone")]: { status: 404, body: { message: "Not Found" } },
      [contents("also-gone")]: { status: 404, body: { message: "Not Found" } },
      [contents("dir")]: { body: [{ type: "file", name: "x" }] },
      [contents("link")]: { body: { type: "symlink", target: "here" } },
      [contents("sub")]: { body: { type: "submodule", submodule_git_url: "https://x" } },
      [COMMIT]: { body: { sha: SHA } },
    });
    await expect(fileTexts(auth, "o/r", SHA, ["here", "gone", "also-gone", "dir", "link", "sub"])).resolves.toEqual([
      "here",
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(calls.filter((c) => c === `GET ${COMMIT}`)).toHaveLength(1);
  });

  test("a directory, a link or a submodule alone asks no commit", async () => {
    const { auth, calls } = fake({
      [contents("dir")]: { body: [] },
      [contents("link")]: { body: { type: "symlink", target: "x" } },
      [contents("sub")]: { body: { type: "submodule" } },
    });
    await expect(fileTexts(auth, "o/r", SHA, ["dir", "link", "sub"])).resolves.toEqual([null, null, null]);
    expect(calls).not.toContain(`GET ${COMMIT}`);
  });

  test.each([404, 403, 422, 500])("rejects a 404 when the commit answers %i", async (status) => {
    const { auth, calls } = fake({
      [contents("gone")]: { status: 404 },
      [COMMIT]: { status, body: { message: "x" } },
    });
    await expect(fileTexts(auth, "o/r", SHA, ["gone"])).rejects.toThrow(/git\/commits.*: \d+/);
    expect(calls.filter((c) => c === `GET ${COMMIT}`)).toHaveLength(1);
  });

  test.each([301, 302, 403, 422, 500, 503])("rejects any other status: %i", async (status) => {
    const { auth } = fake({ [contents("f")]: { status, body: { message: "x" } }, [COMMIT]: {} });
    await expect(fileTexts(auth, "o/r", SHA, ["f"])).rejects.toThrow(`: ${status}`);
  });

  test("rejects when one path fails, though others read", async () => {
    const { auth } = fake({
      [contents("ok")]: file("ok"),
      [contents("bad")]: { status: 500 },
      [COMMIT]: {},
    });
    await expect(fileTexts(auth, "o/r", SHA, ["ok", "bad"])).rejects.toThrow(": 500");
  });

  test("rejects a request that throws", async () => {
    const auth = { request: async (): Promise<never> => { throw new Error("timeout"); } };
    await expect(fileTexts(auth, "o/r", SHA, ["f"])).rejects.toThrow("timeout");
  });

  test("rejects a file above 1 MB, sent without its content", async () => {
    const { auth } = fake({ [contents("big")]: { body: { type: "file", encoding: "none", content: "", size: 2_000_000 } } });
    await expect(fileTexts(auth, "o/r", SHA, ["big"])).rejects.toThrow("without content");
  });

  test.each<[string, unknown]>([
    ["no body", null],
    ["a string", "text"],
    ["no type", { content: "eA==", encoding: "base64", size: 1 }],
    ["an unknown type", { type: "blob", content: "eA==", encoding: "base64", size: 1 }],
    ["no content", { type: "file", encoding: "base64", size: 1 }],
    ["no encoding", { type: "file", content: "eA==", size: 1 }],
    ["no size", { type: "file", encoding: "base64", content: "eA==" }],
    ["empty content for a non-empty file", { type: "file", encoding: "base64", content: "", size: 5 }],
    ["content shorter than its size", { type: "file", encoding: "base64", content: "eA==", size: 2 }],
    ["content not base64", { type: "file", encoding: "base64", content: "!!!!", size: 3 }],
    ["content not UTF-8", { type: "file", encoding: "base64", content: Buffer.from([0xe9, 0x74, 0xe9]).toString("base64"), size: 3 }],
  ])("rejects an answer of no known shape: %s", async (_name, body) => {
    const { auth } = fake({ [contents("f")]: { body }, [COMMIT]: {} });
    await expect(fileTexts(auth, "o/r", SHA, ["f"])).rejects.toThrow(/GitHub GET/);
  });

  test("rejects a repository not named owner/name", async () => {
    const { auth, calls } = fake({});
    await expect(fileTexts(auth, "o", SHA, ["f"])).rejects.toThrow("owner/repo");
    expect(calls).toEqual([]);
  });
});
