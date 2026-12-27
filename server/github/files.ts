// Named files' texts at one commit. A file is said missing (null) only when GitHub says so and the
// commit itself reads; whatever cannot be read rejects, never passing for missing.

import { type AppAuth, GitHubApiError } from "./auth.ts";
import { splitRepo } from "./alert-helpers.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true });
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
// What the contents route names that is no file: a directory comes as an array, these as objects.
const NOT_FILES = new Set(["dir", "symlink", "submodule"]);

interface ContentsFile {
  readonly type?: unknown;
  readonly encoding?: unknown;
  readonly content?: unknown;
  readonly size?: unknown;
}

// One text per path, in the order asked; null where the commit holds no file at the path.
export async function fileTexts(
  auth: Pick<AppAuth, "request">,
  repo: string,
  sha: string,
  paths: readonly string[],
): Promise<(string | null)[]> {
  const [owner, name] = splitRepo(repo, "repo");
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const read = await Promise.all(paths.map(async (file) => {
    const path = `${repoPath}/contents/${file.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(sha)}`;
    const res = await auth.request("GET", path);
    if (res.status === 404) return { missing: true as const };
    if (res.status !== 200) throw new GitHubApiError("GET", path, res.status);
    return { missing: false as const, text: textOf(path, res.body) };
  }));
  if (read.some((r) => r.missing)) {
    // A key that may not read the repository is also answered 404: the commit must read for a 404 to count.
    const path = `${repoPath}/git/commits/${encodeURIComponent(sha)}`;
    const res = await auth.request("GET", path);
    if (res.status !== 200) throw new GitHubApiError("GET", path, res.status, "404 on a commit that does not read");
  }
  return read.map((r) => (r.missing ? null : r.text));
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
