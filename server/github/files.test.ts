import { describe, expect, test } from "vitest";
import type { GitHubResponse } from "./auth.ts";
import { fileTexts } from "./files.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";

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
const TREE = `/repos/o/r/git/trees/${SHA}`;
const FILE = "100644";
const LINK = "120000";

// The commit's trees for entries given by full path and mode; each directory above an entry is a tree.
function trees(entries: Record<string, string>): Record<string, Answer> {
  const dirs = new Map<string, { sha: string; tree: { path: string; mode: string; sha: string }[] }>();
  const dir = (path: string) => {
    let d = dirs.get(path);
    if (d === undefined) {
      d = { sha: path === "" ? SHA : `t${dirs.size}`, tree: [] };
      dirs.set(path, d);
      if (path !== "") {
        const cut = path.lastIndexOf("/");
        dir(path.slice(0, Math.max(cut, 0))).tree.push({ path: path.slice(cut + 1), mode: "040000", sha: d.sha });
      }
    }
    return d;
  };
  dir("");
  for (const [path, mode] of Object.entries(entries)) {
    const cut = path.lastIndexOf("/");
    dir(path.slice(0, Math.max(cut, 0))).tree.push({ path: path.slice(cut + 1), mode, sha: "b" });
  }
  return Object.fromEntries([...dirs.values()].map((d) => [`/repos/o/r/git/trees/${d.sha}`, { body: { sha: d.sha, tree: d.tree, truncated: false } }]));
}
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
      ...trees({ "docs/café menu.md": FILE, "a#b/c.txt": FILE, empty: "100755" }),
    });
    await expect(fileTexts(auth, "o/r", SHA, ["docs/café menu.md", "a#b/c.txt", "empty"])).resolves.toEqual([
      "crème brûlée — 日本語 🍮\n".repeat(10),
      "hash",
      "",
    ]);
    expect(calls.filter((c) => c.includes("/git/commits/"))).toEqual([]);
  });

  test("encodes the owner and the repository", async () => {
    const { auth, calls } = fake({
      [`/repos/o%20o/r%23r/contents/f?ref=${SHA}`]: file("x"),
      [`/repos/o%20o/r%23r/git/trees/${SHA}`]: { body: { tree: [{ path: "f", mode: FILE, sha: "b" }], truncated: false } },
    });
    await expect(fileTexts(auth, "o o/r#r", SHA, ["f"])).resolves.toEqual(["x"]);
    expect(calls).toEqual([`GET /repos/o%20o/r%23r/contents/f?ref=${SHA}`, `GET /repos/o%20o/r%23r/git/trees/${SHA}`]);
  });

  test.each(["main", "v1.0", "a/b", SHA.slice(0, 7), `${SHA}0`, `${SHA.slice(0, 39)}g`])(
    "rejects a ref that is no 40-hex commit, asking nothing: %s",
    async (ref) => {
      const { auth, calls } = fake({});
      await expect(fileTexts(auth, "o/r", ref, ["f"])).rejects.toThrow("40-hex commit");
      expect(calls).toEqual([]);
    },
  );

  test("reads each tree once, however many paths lie below it", async () => {
    const { auth, calls } = fake({
      [contents("d/a")]: file("a"),
      [contents("d/b")]: file("b"),
      [contents("c")]: file("c"),
      ...trees({ "d/a": FILE, "d/b": FILE, c: FILE }),
    });
    await expect(fileTexts(auth, "o/r", SHA, ["d/a", "d/b", "c"])).resolves.toEqual(["a", "b", "c"]);
    expect(calls.filter((c) => c.includes("/git/trees/"))).toEqual([`GET ${TREE}`, "GET /repos/o/r/git/trees/t1"]);
  });

  test("asks nothing for no paths", async () => {
    const { auth, calls } = fake({});
    await expect(fileTexts(auth, "o/r", SHA, [])).resolves.toEqual([]);
    expect(calls).toEqual([]);
  });

  test("says missing for a 404 the tree does not hold, a directory, a link and a submodule, reading the root tree once", async () => {
    const { auth, calls } = fake({
      [contents("here")]: file("here"),
      [contents("gone")]: { status: 404, body: { message: "Not Found" } },
      [contents("also-gone")]: { status: 404, body: { message: "Not Found" } },
      [contents("dir")]: { body: [{ type: "file", name: "x" }] },
      [contents("link")]: { body: { type: "symlink", target: "here" } },
      [contents("sub")]: { body: { type: "submodule", submodule_git_url: "https://x" } },
      ...trees({ here: FILE }),
    });
    await expect(fileTexts(auth, "o/r", SHA, ["here", "gone", "also-gone", "dir", "link", "sub"])).resolves.toEqual([
      "here",
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(calls.filter((c) => c === `GET ${TREE}`)).toHaveLength(1);
    expect(calls.filter((c) => c.includes("/git/commits/"))).toEqual([]);
  });

  test("a directory, a link or a submodule the contents route names itself reads no tree", async () => {
    const { auth, calls } = fake({
      [contents("dir")]: { body: [] },
      [contents("link")]: { body: { type: "symlink", target: "x" } },
      [contents("sub")]: { body: { type: "submodule" } },
    });
    await expect(fileTexts(auth, "o/r", SHA, ["dir", "link", "sub"])).resolves.toEqual([null, null, null]);
    expect(calls.filter((c) => c.includes("/git/"))).toEqual([]);
  });

  test("says missing for a link the contents route followed to its target, the tree's mode telling", async () => {
    const target = file("the target's text");
    const { auth } = fake({
      [contents("link")]: target,
      [contents("in/link/f")]: target,
      [contents("sub")]: target,
      [contents("dir")]: target,
      [contents("unlisted")]: target,
      [contents("real")]: file("real"),
      ...trees({ link: LINK, "in/link": LINK, sub: "160000", "dir/x": FILE, real: FILE }),
    });
    await expect(fileTexts(auth, "o/r", SHA, ["link", "in/link/f", "sub", "dir", "unlisted", "real"])).resolves.toEqual([
      null,
      null,
      null,
      null,
      null,
      "real",
    ]);
  });

  test.each<[string, Answer]>([
    ["a tree that does not read", { status: 500, body: { tree: [{ path: "f", mode: FILE, sha: "b" }], truncated: false } }],
    ["a truncated tree", { body: { tree: [{ path: "f", mode: FILE, sha: "b" }], truncated: true } }],
    ["a tree without its truncated flag", { body: { tree: [{ path: "f", mode: FILE, sha: "b" }] } }],
    ["a tree of no known shape", { body: { truncated: false } }],
    ["an entry of no known shape", { body: { tree: [{ path: "f", sha: "b" }], truncated: false } }],
    ["an unknown mode", { body: { tree: [{ path: "f", mode: "100664", sha: "b" }], truncated: false } }],
  ])("rejects a file whose tree entry cannot be read: %s", async (_name, tree) => {
    const { auth } = fake({ [contents("f")]: file("x"), [TREE]: tree });
    await expect(fileTexts(auth, "o/r", SHA, ["f"])).rejects.toThrow();
  });

  test.each<[string, string, Record<string, string>]>([
    ["at the root", "f", { f: FILE }],
    ["two folders down", "a/b/f", { "a/b/f": FILE }],
  ])("rejects a 404 for a file the tree holds: GitHub contradicts itself, and there is no missing file %s", async (_name, path, entries) => {
    const { auth } = fake({ [contents(path)]: { status: 404, body: { message: "Not Found" } }, ...trees(entries) });
    await expect(fileTexts(auth, "o/r", SHA, [path])).rejects.toThrow("yet the commit's tree holds the file");
  });

  test("says missing for a 404 in a folder that is not there, stopping at the first part not there", async () => {
    const { auth, calls } = fake({ [contents("a/gone/f")]: { status: 404 }, ...trees({ "a/other": FILE }) });
    await expect(fileTexts(auth, "o/r", SHA, ["a/gone/f"])).resolves.toEqual([null]);
    expect(calls).toEqual([`GET ${contents("a/gone/f")}`, `GET ${TREE}`, "GET /repos/o/r/git/trees/t1"]);
  });

  describe("rejects a 404 when the tree cannot confirm it", () => {
    test.each<[string, Answer]>([
      ["a 404", { status: 404, body: { message: "Not Found" } }],
      ["a 403", { status: 403, body: { message: "Forbidden" } }],
      ["a 429", { status: 429, body: { message: "rate limited" } }],
      ["a 500", { status: 500, body: { message: "x" } }],
      ["a cut answer", { body: '{"sha":"0123", "tree": [' }],
      ["a truncated tree", { body: { tree: [], truncated: true } }],
    ])("cannot confirm it: %s", async (_name, tree) => {
      const { auth, calls } = fake({ [contents("gone")]: { status: 404 }, [TREE]: tree });
      await expect(fileTexts(auth, "o/r", SHA, ["gone"])).rejects.toThrow(/git\/trees/);
      expect(calls).toEqual([`GET ${contents("gone")}`, `GET ${TREE}`]);
    });

    test("cannot confirm it: a timeout", async () => {
      const calls: string[] = [];
      const auth = {
        async request<T = unknown>(method: string, path: string): Promise<GitHubResponse<T>> {
          calls.push(`${method} ${path}`);
          if (path.includes("/git/trees/")) throw new Error("timeout");
          return { status: 404, headers: new Headers(), body: null as T };
        },
      };
      await expect(fileTexts(auth, "o/r", SHA, ["gone"])).rejects.toThrow("timeout");
      expect(calls).toEqual([`GET ${contents("gone")}`, `GET ${TREE}`]);
    });
  });

  test.each([301, 302, 403, 422, 500, 503])("rejects any other status: %i", async (status) => {
    const { auth } = fake({ [contents("f")]: { status, body: { message: "x" } } });
    await expect(fileTexts(auth, "o/r", SHA, ["f"])).rejects.toThrow(`: ${status}`);
  });

  test("rejects when one path fails, though others read", async () => {
    const { auth } = fake({
      [contents("ok")]: file("ok"),
      [contents("bad")]: { status: 500 },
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
    const { auth } = fake({ [contents("f")]: { body } });
    await expect(fileTexts(auth, "o/r", SHA, ["f"])).rejects.toThrow(/GitHub GET/);
  });

  test("rejects a repository not named owner/name", async () => {
    const { auth, calls } = fake({});
    await expect(fileTexts(auth, "o", SHA, ["f"])).rejects.toThrow("owner/repo");
    expect(calls).toEqual([]);
  });
});
