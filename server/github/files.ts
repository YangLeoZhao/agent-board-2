// Named files' texts at one commit. A file is said missing (null) only when the commit's own trees, read from
// the root down, do not hold it; whatever cannot be read rejects, never passing for missing.

import { type AppAuth, GitHubApiError } from "./auth.ts";
import { splitRepo } from "./alert-helpers.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true });
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
// A commit, not a branch or tag that could move between the reads.
const COMMIT_SHA = /^[0-9a-f]{40}$/i;
// What the contents route names that is no file: a directory comes as an array, these as objects.
const NOT_FILES = new Set(["dir", "symlink", "submodule"]);
// Git tree modes: a regular file, then what the tree holds that is no file.
const FILE_MODES = new Set(["100644", "100755"]);
const NOT_FILE_MODES = new Set(["040000", "120000", "160000"]);

interface ContentsFile {
  readonly type?: unknown;
  readonly encoding?: unknown;
  readonly content?: unknown;
  readonly size?: unknown;
}

interface TreeEntry {
  readonly path: string;
  readonly mode: string;
  readonly sha: string;
}

type Request = Pick<AppAuth, "request">["request"];

// One text per path, in the order asked; null where the commit holds no file at the path.
export async function fileTexts(
  auth: Pick<AppAuth, "request">,
  repo: string,
  sha: string,
  paths: readonly string[],
): Promise<(string | null)[]> {
  const [owner, name] = splitRepo(repo, "repo");
  if (!COMMIT_SHA.test(sha)) throw new Error(`sha must be a 40-hex commit, got ${JSON.stringify(sha)}`);
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const read = await Promise.all(paths.map(async (file) => {
    const path = `${repoPath}/contents/${file.split("/").map(encodeURIComponent).join("/")}?ref=${sha}`;
    const res = await auth.request("GET", path);
    if (res.status === 404) return { missing: true as const, path };
    if (res.status !== 200) throw new GitHubApiError("GET", path, res.status);
    return { missing: false as const, text: textOf(path, res.body) };
  }));
  // The commit's trees have the last word. A 404 is no proof: GitHub answers from several copies, and one that is behind
  // may not know the commit yet (or the key may not read the repository). A tree is read by its hash, so it is right or
  // it does not read. The contents route also answers a link to a file with the target's text, typed "file": the tree,
  // which follows nothing, says whether each such path is a file.
  const trees = treeReader(auth.request.bind(auth), repoPath, sha);
  return Promise.all(paths.map(async (file, i) => {
    const r = read[i]!;
    // A directory, link or submodule the contents route names itself is no file, with no tree to read.
    if (!r.missing && r.text === null) return null;
    const held = await isFileInTree(trees, file);
    if (r.missing && held) throw new GitHubApiError("GET", r.path, 404, "yet the commit's tree holds the file");
    return r.missing || !held ? null : r.text;
  }));
}

function textOf(path: string, body: unknown): string | null {
  if (Array.isArray(body)) return null;
  const file = (typeof body === "object" && body !== null ? body : {}) as ContentsFile;
  if (typeof file.type === "string" && NOT_FILES.has(file.type)) return null;
  if (file.type !== "file") throw new GitHubApiError("GET", path, 200, "unknown contents shape");
  // Above 1 MB GitHub sends encoding "none" and no content: unread, not empty.
  if (file.encoding !== "base64" || typeof file.content !== "string" || typeof file.size !== "number") {
    throw new GitHubApiError("GET", path, 200, "file without content");
  }
  const b64 = file.content.replace(/\s+/g, "");
  if (!BASE64.test(b64)) throw new GitHubApiError("GET", path, 200, "content is not base64");
  const bytes = Buffer.from(b64, "base64");
  if (bytes.length !== file.size) throw new GitHubApiError("GET", path, 200, "content shorter than size");
  try {
    return utf8.decode(bytes);
  } catch {
    throw new GitHubApiError("GET", path, 200, "content is not UTF-8");
  }
}

// Each tree read once, by its sha (the commit's for the root), shared by every path below it.
function treeReader(request: Request, repoPath: string, commit: string) {
  const cache = new Map<string, Promise<TreeEntry[]>>();
  return (treeSha: string = commit): Promise<TreeEntry[]> => {
    let tree = cache.get(treeSha);
    if (tree === undefined) {
      tree = readTree(request, `${repoPath}/git/trees/${encodeURIComponent(treeSha)}`);
      cache.set(treeSha, tree);
    }
    return tree;
  };
}

async function readTree(request: Request, path: string): Promise<TreeEntry[]> {
  const res = await request("GET", path);
  if (res.status !== 200) throw new GitHubApiError("GET", path, res.status);
  const body = (typeof res.body === "object" && res.body !== null ? res.body : {}) as { tree?: unknown; truncated?: unknown };
  // A truncated tree may hold the entry it does not list.
  if (body.truncated !== false || !Array.isArray(body.tree)) throw new GitHubApiError("GET", path, 200, "unknown tree shape");
  return body.tree.map((e: unknown) => {
    const entry = (typeof e === "object" && e !== null ? e : {}) as Partial<Record<keyof TreeEntry, unknown>>;
    if (typeof entry.path !== "string" || typeof entry.mode !== "string" || typeof entry.sha !== "string") {
      throw new GitHubApiError("GET", path, 200, "unknown tree entry shape");
    }
    return { path: entry.path, mode: entry.mode, sha: entry.sha };
  });
}

// Walks the path down the commit's trees: a file only when every part above it is a directory and
// its own entry is a regular file. A path the full trees do not hold is no file at the commit.
async function isFileInTree(trees: (sha?: string) => Promise<TreeEntry[]>, file: string): Promise<boolean> {
  const parts = file.split("/");
  let treeSha: string | undefined;
  for (const [i, part] of parts.entries()) {
    const entry = (await trees(treeSha)).find((e) => e.path === part);
    if (entry === undefined) return false;
    const last = i === parts.length - 1;
    if (last && FILE_MODES.has(entry.mode)) return true;
    if (!last && entry.mode === "040000") {
      treeSha = entry.sha;
      continue;
    }
    if (FILE_MODES.has(entry.mode) || NOT_FILE_MODES.has(entry.mode)) return false;
    throw new Error(`unknown git tree mode ${JSON.stringify(entry.mode)} at ${JSON.stringify(file)}`);
  }
  return false;
}
