// A stand-in for factory-sandbox on GitHub, with state, for the probe tests. By
// default it answers as the design assumes GitHub does. Each quirk makes it
// answer otherwise in one way, and `answer` replaces any one answer outright.
import { createHash } from "node:crypto";
import { normalizeOwner, ownersForFile, parseCodeowners } from "../../server/github/codeowners.ts";
import { REVIEW_ACROSS } from "../../server/sim/github.ts";
import { type Reply, type Seen, fakeGitHub } from "./fake-github.ts";
import { client } from "./github.ts";
import { type Clock, type Ctx, rest } from "./sandbox.ts";

export interface Quirks {
  mergeIgnoresSha: boolean; // 01
  mergeIgnoresBehind: boolean; // 02
  mergeIgnoresApproval: boolean; // 03
  refusesButMerges: boolean; // 01, 02, 03
  authorCanApprove: boolean; // 04
  appApprovalIgnored: boolean; // 04
  pushKeepsApproval: boolean; // 05
  updateDismisses: boolean; // 06: GitHub's merge of main dismisses an approval (REVIEW_ACROSS otherwise)
  conflictAnswer: number; // 07
  emptyHeadAnswer: number; // 07: a merge with an empty head
  mergeCommitLate: boolean; // 07
  mergeCommitLacksMain: boolean; // 07
  mergeCommitLacksBranch: boolean; // 07
  mergeCommitCommitter: string; // 07
  mergeCommitVerified: boolean; // 07
  squashTreeDiffers: boolean; // 08
  deletesMergedBranches: boolean; // 08
  rerunKeepsId: boolean; // 09
  rerunSkipsPending: boolean; // 09
  compareKeepsForkPoint: boolean; // 10
  compareStale: boolean; // 10
  compareLagReads: number; // 10: the first reads of each new head's comparison answer 200 with no files
  compareLagWrongBase: boolean; // 10: those lagging answers name the head's fork point as its merge base
  ownersHiddenReads: number; // 11
  tokenScopeIgnored: boolean; // 12
  tokenRepositories: string[]; // 12
  tokenExtraWrite: boolean; // 12
  cancelConcludes: string; // 13
  ciFinishesBeforeCancel: boolean; // 13
  suiteRunHiddenReads: number; // 13
  threadsDoNotBlock: boolean; // 14
  // What GitHub calls a PR that nothing blocks: clean, or has_hooks or unstable.
  readyState: string;
  commentsBlock: boolean; // 14
  codeowners: string; // 11, 15: main's CODEOWNERS
  ownerReviewNotRequired: boolean; // 15
  workflowsWritable: boolean; // 15
  gitPushWorkflowAllowed: boolean; // 17
}

// Time that passes only when the code under test sleeps. A loop that reads the clock again and again
// without sleeping fails here, where it would otherwise spin for ever; so does a sleep past `limitMs`.
export function fakeClock(limitMs = Infinity) {
  let t = 0;
  let spins = 0;
  const sleeps: number[] = [];
  const clock: Clock = {
    now: () => {
      if (++spins > 1000) throw new Error("the clock was read 1000 times with no sleep: a wait is not sleeping");
      return t;
    },
    sleep: async (ms) => {
      spins = 0;
      sleeps.push(ms);
      t += ms;
      if (t > limitMs) throw new Error(`waited ${t} ms in fake time, past the ${limitMs} ms allowed: a wait is not taking its length from ctx.time`);
    },
  };
  return { clock, sleeps, elapsed: () => t };
}

export const DOCUMENTED: Quirks = {
  mergeIgnoresSha: false,
  mergeIgnoresBehind: false,
  mergeIgnoresApproval: false,
  refusesButMerges: false,
  authorCanApprove: false,
  appApprovalIgnored: false,
  pushKeepsApproval: false,
  updateDismisses: false,
  conflictAnswer: 409,
  emptyHeadAnswer: 404, // run 48788191511: 404 "Head does not exist"
  mergeCommitLate: false,
  mergeCommitLacksMain: false,
  mergeCommitLacksBranch: false,
  mergeCommitCommitter: "web-flow",
  mergeCommitVerified: true,
  squashTreeDiffers: false,
  deletesMergedBranches: false,
  rerunKeepsId: false,
  rerunSkipsPending: false,
  compareKeepsForkPoint: false,
  compareStale: false,
  compareLagReads: 0,
  compareLagWrongBase: false,
  ownersHiddenReads: 1,
  tokenScopeIgnored: false,
  tokenRepositories: ["o/r"],
  tokenExtraWrite: false,
  cancelConcludes: "cancelled",
  ciFinishesBeforeCancel: false,
  suiteRunHiddenReads: 0,
  threadsDoNotBlock: false,
  readyState: "clean",
  commentsBlock: false,
  codeowners: "/owned/ @leo\n/.github/ @leo\n",
  ownerReviewNotRequired: false,
  workflowsWritable: false,
  gitPushWorkflowAllowed: false,
};

type Files = Record<string, string>;
interface Commit {
  sha: string;
  files: Files;
  parents: string[];
  // The main commit this one contains, and the one its branch first forked from.
  mainBase: string;
  forkBase: string;
}
interface Run {
  id: number;
  head_sha: string;
  status: string;
  conclusion: string | null;
  // Reads left before it completes; null while it waits to be cancelled.
  readsLeft: number | null;
  outcome: string;
}
interface Pull {
  number: number;
  branch: string;
  state: string;
  merged: boolean;
  reviews: { id: number; app: string; state: string; commit_id: string; submitted_at: string; hiddenReads: number }[];
  threads: Set<number>;
  comments: number;
  owners: string[];
  ownersHiddenReads: number;
  unknownReads: number;
  // The head it merged at, which outlives its branch, and the squash commit SHA.
  mergedHead: string | null;
  mergeSha: string | null;
}

const hash = (v: unknown) => createHash("sha1").update(JSON.stringify(v)).digest("hex");
const blob = (text: string) => hash(["blob", text]);
const lines = (s: string | undefined) => (s === undefined ? [] : s.split("\n"));

// A line diff: "=", "-" or "+" for each line, by longest common subsequence.
function diff(a: string[], b: string[]): [string, string][] {
  const n = a.length;
  const m = b.length;
  const l = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) l[i]![j] = a[i] === b[j] ? l[i + 1]![j + 1]! + 1 : Math.max(l[i + 1]![j]!, l[i]![j + 1]!);
  const ops: [string, string][] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      ops.push(["=", a[i++]!]);
      j++;
    } else if (j < m && (i >= n || l[i]![j + 1]! >= l[i + 1]![j]!)) ops.push(["+", b[j++]!]);
    else ops.push(["-", a[i++]!]);
  }
  return ops;
}

// The changes from a to b as [start, end) ranges of a, each with its replacement.
function hunks(a: string[], b: string[]): { start: number; end: number; text: string[] }[] {
  const out: { start: number; end: number; text: string[] }[] = [];
  let i = 0;
  let open: { start: number; end: number; text: string[] } | null = null;
  for (const [op, line] of diff(a, b)) {
    if (op === "=") {
      open = null;
      i++;
      continue;
    }
    if (!open) {
      open = { start: i, end: i, text: [] };
      out.push(open);
    }
    if (op === "-") open.end = ++i;
    else open.text.push(line);
  }
  return out;
}

// A three-way merge of one file, or "conflict". Hunks that touch are a conflict, as in git.
function merge3(base: string | undefined, ours: string | undefined, theirs: string | undefined): string | undefined | "conflict" {
  if (ours === theirs) return ours;
  if (ours === base) return theirs;
  if (theirs === base) return ours;
  if (ours === undefined || theirs === undefined) return "conflict";
  const b = lines(base);
  const hs = [...hunks(b, lines(ours)), ...hunks(b, lines(theirs))].sort((x, y) => x.start - y.start);
  for (let k = 1; k < hs.length; k++) if (hs[k]!.start <= hs[k - 1]!.end) return "conflict";
  const out: string[] = [];
  let i = 0;
  for (const h of hs) {
    out.push(...b.slice(i, h.start), ...h.text);
    i = h.end;
  }
  return [...out, ...b.slice(i)].join("\n");
}

// A unified diff with three lines of context and real line numbers in its hunk headers.
function patch(a: string[], b: string[]): string {
  const ops = diff(a, b);
  const out: string[] = [];
  let k = 0;
  let ai = 1;
  let bi = 1;
  while (k < ops.length) {
    if (ops[k]![0] === "=") {
      k++;
      ai++;
      bi++;
      continue;
    }
    let start = k;
    let back = 0;
    while (start > 0 && back < 3 && ops[start - 1]![0] === "=") {
      start--;
      back++;
    }
    let end = k;
    let quiet = 0;
    while (end < ops.length && quiet < 7) {
      quiet = ops[end]![0] === "=" ? quiet + 1 : 0;
      end++;
    }
    end -= Math.max(0, quiet - 3);
    const body = ops.slice(start, end);
    const as = ai - back;
    const bs = bi - back;
    const al = body.filter(([o]) => o !== "+").length;
    const bl = body.filter(([o]) => o !== "-").length;
    out.push(`@@ -${as},${al} +${bs},${bl} @@`, ...body.map(([o, l]) => `${o === "=" ? " " : o}${l}`));
    for (const [o] of ops.slice(k, end)) {
      if (o !== "+") ai++;
      if (o !== "-") bi++;
    }
    k = end;
  }
  return out.join("\n");
}

const MAIN_FILES: Files = {
  "app/main.py": "def answer():\n    return 42\n",
  "README.md": "sandbox\n",
  "tests/test_app.py": "def test_ok():\n    assert True\n",
};

export async function fakeSandbox(quirks: Partial<Quirks> = {}, answer?: (req: Seen) => Reply | undefined) {
  const q = { ...DOCUMENTED, ...quirks };
  const commits = new Map<string, Commit>();
  const refs = new Map<string, string>();
  const pulls = new Map<number, Pull>();
  const runs: Run[] = [];
  const tokens = new Map<string, { app: string; readOnly: boolean }>([
    ["tb", { app: "builder", readOnly: false }],
    ["tr", { app: "reviewer", readOnly: false }],
  ]);
  let ids = 100;
  // The last comparison of each branch, for the quirk compareStale.
  const compared = new Map<string, Reply>();
  // Reads of each head's comparison so far, for the quirk compareLagReads.
  const compareReads = new Map<string, number>();
  // Merge commits not yet readable, for the quirk mergeCommitLate.
  const late = new Set<string>();

  const commit = (files: Files, parents: string[], mainBase: string | null, forkBase: string | null): Commit => {
    const sha = hash([files, parents, ids++]);
    const c = { sha, files, parents, mainBase: mainBase ?? sha, forkBase: forkBase ?? mainBase ?? sha };
    commits.set(sha, c);
    return c;
  };
  refs.set("main", commit({ ...MAIN_FILES, CODEOWNERS: q.codeowners }, [], null, null).sha);
  const tip = (b: string) => commits.get(refs.get(b)!)!;
  // Uses the real CODEOWNERS parser/matcher from server/github/codeowners.ts (#121).
  const ownersOf = (changed: string[]) => {
    const rules = parseCodeowners(tip("main").files["CODEOWNERS"] ?? "");
    const owners = new Set<string>();
    for (const file of changed) {
      for (const owner of ownersForFile(rules, file)) {
        owners.add(normalizeOwner(owner));
      }
    }
    return [...owners];
  };
  const prOf = (branch: string) => [...pulls.values()].find((p) => p.branch === branch && p.state === "open");

  const startCi = (sha: string) => {
    const files = commits.get(sha)!.files;
    const text = Object.keys(files)
      .filter((n) => /(^|\/)(test_[^/]*|[^/]*_test)\.py$/.test(n))
      .map((n) => files[n])
      .join("\n");
    const id = ids++;
    const slow = text.includes("sleep(600)");
    const outcome = text.includes("RuntimeError") ? "failure" : "success";
    if (slow && q.ciFinishesBeforeCancel)
      runs.push({ id, head_sha: sha, status: "completed", conclusion: "success", readsLeft: 0, outcome: "success" });
    else runs.push({ id, head_sha: sha, status: "queued", conclusion: null, readsLeft: slow ? null : 1, outcome });
  };
  const mergeable = (p: Pull) => {
    const head = p.mergedHead ? commits.get(p.mergedHead)! : tip(p.branch);
    const upToDate = head.mainBase === refs.get("main");
    const run = runs.findLast((r) => r.head_sha === head.sha);
    const approved = p.reviews.some((r) => r.app === "reviewer" && r.state === "APPROVED") && !q.appApprovalIgnored;
    const blockedBy = [
      !upToDate && !q.mergeIgnoresBehind && "behind",
      !approved && !q.mergeIgnoresApproval && "review",
      // Nobody here can approve as an owner.
      p.owners.length > 0 && !q.ownerReviewNotRequired && "owner",
      run?.conclusion !== "success" && "ci",
      p.threads.size > 0 && !q.threadsDoNotBlock && "thread",
      p.comments > 0 && q.commentsBlock && "comment",
    ].filter(Boolean);
    return { upToDate, blockedBy };
  };
  // The PR's diff, as its comparison with main shows it.
  const diffOf = (c: Commit) => {
    const base = commits.get(c.mainBase)!.files;
    return [...new Set([...Object.keys(base), ...Object.keys(c.files)])].filter((n) => base[n] !== c.files[n]).sort().map((n) => `${n}\n${patch(lines(base[n]), lines(c.files[n]))}`).join("\n");
  };
  // A branch moved from `from`: by a content push, GitHub's merge of main, or a merge of main pushed with git.
  const changed = (branch: string, by: "push" | "update" | "gitMerge", from: Commit) => {
    const p = prOf(branch);
    if (!p) return;
    const to = tip(branch);
    startCi(to.sha);
    p.unknownReads = 1;
    const fate =
      by === "push" ? (q.pushKeepsApproval ? "left" : REVIEW_ACROSS.contentPush)
      : by === "gitMerge" ? REVIEW_ACROSS.gitMerge
      : q.updateDismisses ? "dismissed"
      : diffOf(from) === diffOf(to) ? REVIEW_ACROSS.apiUpdate : REVIEW_ACROSS.apiUpdateNear;
    for (const r of p.reviews) {
      if (r.state !== "APPROVED") continue;
      if (fate === "dismissed") Object.assign(r, { state: "DISMISSED", hiddenReads: 1 });
      else if (fate === "moved" && r.commit_id === from.sha) r.commit_id = to.sha;
    }
  };
  // Main merged into a branch, three ways, as GitHub's merge or git's makes it; null on a conflict.
  const mergeMain = (branch: string): Commit | null => {
    const ours = tip(branch);
    const main = tip("main");
    const base = commits.get(ours.mainBase)!.files;
    const files: Files = {};
    for (const n of new Set([...Object.keys(base), ...Object.keys(ours.files), ...Object.keys(main.files)])) {
      const merged = merge3(base[n], ours.files[n], main.files[n]);
      if (merged === "conflict") return null;
      if (merged !== undefined) files[n] = merged;
    }
    const parents = [q.mergeCommitLacksBranch ? null : ours.sha, q.mergeCommitLacksMain ? null : main.sha].filter((x) => x !== null);
    const c = commit(files, parents, main.sha, ours.forkBase);
    refs.set(branch, c.sha);
    return c;
  };

  const handle = (req: Seen): Reply => {
    const auth = tokens.get((req.authorization ?? "").replace(/^Bearer /, ""));
    const [path = "", query = ""] = req.path.split("?");
    const params = new URLSearchParams(query);
    const body = (req.body ?? {}) as Record<string, any>;
    const m = (re: RegExp) => re.exec(path);
    let x: RegExpExecArray | null;

    if (req.method === "POST" && (x = m(/^\/app\/installations\/\d+\/access_tokens$/))) {
      const token = `t${ids++}`;
      const readOnly = !!body.permissions && Object.values(body.permissions).every((v) => v === "read") && !q.tokenScopeIgnored;
      tokens.set(token, { app: "builder", readOnly });
      const permissions = q.tokenScopeIgnored || !body.permissions ? { contents: "write", metadata: "read" } : { ...body.permissions, metadata: "read" };
      if (q.tokenExtraWrite) permissions.issues = "write";
      return { status: 201, body: { token, permissions, repositories: q.tokenRepositories.map((full_name) => ({ full_name })) } };
    }
    if (!auth) return { status: 401, body: { message: "Bad credentials" } };
    if (req.method === "DELETE" && path === "/installation/token") return { status: 204 };
    // GraphQL's reviewDecision, the one query the probes make: approved while an approval stands.
    if (req.method === "POST" && path === "/graphql") {
      const p = pulls.get(Number(body.variables?.n));
      const reviewDecision = p?.reviews.some((v) => v.state === "APPROVED") ? "APPROVED" : "REVIEW_REQUIRED";
      return { status: 200, body: { data: { repository: { pullRequest: p === undefined ? null : { reviewDecision } } } } };
    }
    if (!path.startsWith("/repos/o/r")) return { status: 404, body: { message: "Not Found" } };
    const r = path.slice("/repos/o/r".length);

    if (req.method === "GET" && r === "") return { status: 200, body: { full_name: "o/r" } };
    // Classic protection is refused to an App without the Administration permission; no rulesets.
    if (req.method === "GET" && r === "/branches/main/protection") return { status: 403, body: { message: "Resource not accessible by integration" } };
    if (req.method === "GET" && r === "/rules/branches/main") return { status: 200, body: [] };
    if (req.method === "GET" && (x = /^\/git\/ref\/heads\/(.+)$/.exec(r))) {
      const sha = refs.get(x[1]!);
      return sha ? { status: 200, body: { object: { sha } } } : { status: 404, body: { message: "Not Found" } };
    }
    if (req.method === "POST" && r === "/git/refs") {
      if (auth.readOnly) return { status: 403, body: { message: "Resource not accessible by integration" } };
      const name = String(body.ref).replace(/^refs\/heads\//, "");
      if (refs.has(name)) return { status: 422, body: { message: "Reference already exists" } };
      refs.set(name, body.sha);
      return { status: 201, body: {} };
    }
    if (req.method === "DELETE" && (x = /^\/git\/refs\/heads\/(.+)$/.exec(r))) {
      if (!refs.delete(x[1]!)) return { status: 422, body: { message: "Reference does not exist" } };
      return { status: 204 };
    }
    if ((x = /^\/contents\/(.+)$/.exec(r))) {
      const file = decodeURIComponent(x[1]!);
      if (req.method === "GET") {
        const ref = params.get("ref")!;
        const text = (commits.get(ref) ?? tip(ref)).files[file];
        if (text === undefined) return { status: 404, body: { message: "Not Found" } };
        return { status: 200, body: { content: Buffer.from(text).toString("base64"), sha: blob(text) } };
      }
      if (file.startsWith(".github/workflows/") && !q.workflowsWritable)
        return { status: 403, body: { message: "Resource not accessible by integration" } };
      if (req.method === "DELETE") {
        const head = tip(body.branch);
        const old = head.files[file];
        if (old === undefined) return { status: 404, body: { message: "Not Found" } };
        if (body.sha !== blob(old)) return { status: 409, body: { message: "sha does not match" } };
        const nextFiles = { ...head.files };
        delete nextFiles[file];
        const isMain = body.branch === "main";
        const c = commit(nextFiles, [head.sha], isMain ? null : head.mainBase, isMain ? null : head.forkBase);
        refs.set(body.branch, c.sha);
        changed(body.branch, "push", head);
        return { status: 200, body: { commit: { sha: c.sha } } };
      }
      const head = tip(body.branch);
      const old = head.files[file];
      if (old !== undefined && body.sha !== blob(old)) return { status: 409, body: { message: "sha does not match" } };
      const text = Buffer.from(body.content, "base64").toString("utf8");
      const isMain = body.branch === "main";
      const c = commit({ ...head.files, [file]: text }, [head.sha], isMain ? null : head.mainBase, isMain ? null : head.forkBase);
      refs.set(body.branch, c.sha);
      changed(body.branch, "push", head);
      return { status: 201, body: { commit: { sha: c.sha } } };
    }
    if (req.method === "GET" && (x = /^\/git\/trees\/(\w+)$/.exec(r)))
      return { status: 200, body: { tree: Object.keys(commits.get(x[1]!)!.files).map((p) => ({ path: p, type: "blob" })) } };
    if (req.method === "GET" && (x = /^\/git\/commits\/(\w+)$/.exec(r))) {
      const c = commits.get(x[1]!)!;
      if (late.delete(c.sha)) return { status: 404, body: { message: "Not Found" } };
      return { status: 200, body: { sha: c.sha, tree: { sha: hash(c.files) }, parents: c.parents.map((sha) => ({ sha })) } };
    }
    if (req.method === "GET" && (x = /^\/commits\/(\w+)$/.exec(r))) {
      const c = commits.get(x[1]!)!;
      return {
        status: 200,
        body: {
          sha: c.sha,
          author: { login: "factory-builder[bot]" },
          committer: { login: q.mergeCommitCommitter },
          commit: { verification: { verified: q.mergeCommitVerified } },
          parents: c.parents.map((sha) => ({ sha })),
        },
      };
    }
    if (req.method === "GET" && (x = /^\/compare\/([^.]+)\.\.\.(.+)$/.exec(r))) {
      // The base is main, by name or by its SHA; the head a branch or a commit.
      if (x[1] !== "main" && x[1] !== tip("main").sha) return { status: 404, body: { message: "Not Found" } };
      const head = refs.has(x[2]!) ? tip(x[2]!) : commits.get(x[2]!);
      if (head === undefined) return { status: 404, body: { message: "Not Found" } };
      const reads = (compareReads.get(head.sha) ?? 0) + 1;
      compareReads.set(head.sha, reads);
      if (reads <= q.compareLagReads) {
        const named = q.compareLagWrongBase ? head.forkBase : head.mainBase;
        return { status: 200, body: { status: "ahead", ahead_by: 1, behind_by: 0, total_commits: 1, merge_base_commit: { sha: named }, files: [] } };
      }
      const cached = compared.get(x[2]!);
      if (q.compareStale && cached) return cached;
      const base = commits.get(q.compareKeepsForkPoint ? head.forkBase : head.mainBase)!.files;
      const names = [...new Set([...Object.keys(base), ...Object.keys(head.files)])].filter((n) => base[n] !== head.files[n]);
      const files = names.map((n) => ({
        filename: n,
        status: base[n] === undefined ? "added" : head.files[n] === undefined ? "removed" : "modified",
        sha: blob(head.files[n] ?? ""),
        patch: patch(lines(base[n]), lines(head.files[n])),
      }));
      const merge_base_commit = { sha: head.mainBase };
      compared.set(x[2]!, { status: 200, body: { merge_base_commit, files } });
      return { status: 200, body: { merge_base_commit, files } };
    }
    if (req.method === "POST" && r === "/merges") {
      if (!body.head) return { status: q.emptyHeadAnswer, body: { message: "Head does not exist" } };
      if (!body.base) return { status: 422, body: { message: "Validation Failed" } };
      const ours = tip(body.base);
      if (ours.mainBase === tip("main").sha) return { status: 204 };
      const c = mergeMain(body.base);
      if (c === null) return { status: q.conflictAnswer, body: { message: "Merge conflict" } };
      changed(body.base, "update", ours);
      if (q.mergeCommitLate) late.add(c.sha);
      return { status: 201, body: { sha: c.sha } };
    }
    if (req.method === "POST" && r === "/pulls") {
      const number = ids++;
      const head = tip(body.head);
      const base = commits.get(head.mainBase)!.files;
      const changedPaths = [...new Set([...Object.keys(base), ...Object.keys(head.files)])].filter(
        (n) => head.files[n] !== base[n],
      );
      const owners = ownersOf(changedPaths);
      pulls.set(number, {
        number,
        branch: body.head,
        state: "open",
        merged: false,
        reviews: [],
        threads: new Set(),
        comments: 0,
        owners,
        ownersHiddenReads: q.ownersHiddenReads,
        unknownReads: 1,
        mergedHead: null,
        mergeSha: null,
      });
      startCi(head.sha);
      return { status: 201, body: { number } };
    }
    if ((x = /^\/pulls\/(\d+)(\/.*)?$/.exec(r))) {
      const p = pulls.get(Number(x[1]))!;
      const rest = x[2] ?? "";
      const head = p.mergedHead ? commits.get(p.mergedHead)! : tip(p.branch);
      if (req.method === "GET" && rest === "") {
        const { upToDate, blockedBy } = mergeable(p);
        const unknown = p.state === "open" && p.unknownReads-- > 0;
        const visible = p.ownersHiddenReads-- <= 0;
        return {
          status: 200,
          body: {
            number: p.number,
            state: p.state,
            merged: p.merged,
            head: { sha: head.sha, ref: p.branch },
            mergeable: unknown ? null : true,
            mergeable_state: unknown ? "unknown" : blockedBy.length === 0 ? q.readyState : !upToDate ? "behind" : "blocked",
            requested_reviewers: visible ? p.owners.map((login) => ({ login })) : [],
            requested_teams: [],
          },
        };
      }
      if (req.method === "PATCH") {
        p.state = body.state;
        return { status: 200, body: {} };
      }
      if (req.method === "POST" && rest === "/reviews") {
        if (auth.app === "builder" && !q.authorCanApprove)
          return { status: 422, body: { message: "Can not approve your own pull request" } };
        const submitted_at = new Date(Date.UTC(2026, 11, 10) + ids * 1000).toISOString();
        const review = { id: ids++, app: auth.app, state: "APPROVED", commit_id: body.commit_id, submitted_at, hiddenReads: 0 };
        p.reviews.push(review);
        p.unknownReads = 1;
        return { status: 200, body: { id: review.id } };
      }
      if (req.method === "GET" && rest === "/reviews")
        return {
          status: 200,
          body: p.reviews.map((v) => ({
            id: v.id,
            user: { login: `factory-${v.app}[bot]` },
            commit_id: v.commit_id,
            submitted_at: v.submitted_at,
            state: v.state === "DISMISSED" && v.hiddenReads-- > 0 ? "APPROVED" : v.state,
          })),
        };
      if (req.method === "POST" && rest === "/comments") {
        const id = ids++;
        p.threads.add(id);
        return { status: 201, body: { id } };
      }
      if (req.method === "PUT" && rest === "/merge") {
        if (p.merged) return { status: 200, body: { sha: p.mergeSha, merged: true, message: "Pull Request successfully merged" } };
        const refusal =
          body.sha !== head.sha && !q.mergeIgnoresSha
            ? { status: 409, body: { message: "Head branch was modified. Review and try the merge again." } }
            : mergeable(p).blockedBy.length > 0
              ? { status: 405, body: { message: "Pull Request is not mergeable" } }
              : null;
        if (refusal && !q.refusesButMerges) return refusal;
        const main = tip("main");
        const files = q.squashTreeDiffers ? { ...head.files, "extra.txt": "x" } : head.files;
        const c = commit(files, [main.sha], null, null);
        refs.set("main", c.sha);
        Object.assign(p, { merged: true, state: "closed", mergedHead: head.sha, mergeSha: c.sha });
        if (q.deletesMergedBranches) refs.delete(p.branch);
        for (const other of pulls.values()) other.unknownReads = 1;
        return refusal ?? { status: 200, body: { sha: c.sha, merged: true, message: "Pull Request successfully merged" } };
      }
    }
    if (req.method === "DELETE" && (x = /^\/pulls\/comments\/(\d+)$/.exec(r))) {
      for (const p of pulls.values()) p.threads.delete(Number(x[1]));
      return { status: 204 };
    }
    if (req.method === "POST" && (x = /^\/issues\/(\d+)\/comments$/.exec(r))) {
      pulls.get(Number(x[1]))!.comments++;
      return { status: 201, body: { id: ids++ } };
    }
    if (req.method === "GET" && (x = /^\/commits\/(\w+)\/check-runs$/.exec(r))) {
      const mine = runs.filter((c) => c.head_sha === x![1]);
      const shown = params.get("filter") === "latest" ? mine.slice(-1) : mine;
      const body = { check_runs: shown.map((c) => ({ ...c, check_suite: { id: c.id } })) };
      for (const c of mine)
        if (c.readsLeft !== null && c.status !== "completed")
          if (c.readsLeft-- <= 0) Object.assign(c, { status: "completed", conclusion: c.outcome });
          else c.status = "in_progress";
      return { status: 200, body };
    }
    if (req.method === "GET" && r === "/actions/runs") {
      const sha = params.get("head_sha");
      if (sha !== null) {
        const mine = runs.filter((c) => c.head_sha === sha);
        const latest = mine.at(-1);
        const first = mine[0];
        return {
          status: 200,
          body: {
            workflow_runs: first && latest
              ? [{ id: first.id * 10, check_suite_id: latest.id, status: latest.status, conclusion: latest.conclusion, run_attempt: mine.length }]
              : [],
          },
        };
      }
      const suiteId = Number(params.get("check_suite_id"));
      const suiteRun = runs.find((c) => c.id === suiteId);
      if (suiteRun && (suiteRun as Run & { hidden?: number }).hidden === undefined) {
        (suiteRun as Run & { hidden?: number }).hidden = q.suiteRunHiddenReads;
      }
      if (suiteRun && ((suiteRun as Run & { hidden?: number }).hidden ?? 0) > 0) {
        (suiteRun as Run & { hidden?: number }).hidden!--;
        return { status: 200, body: { workflow_runs: [] } };
      }
      return { status: 200, body: { workflow_runs: [{ id: suiteId * 10 }] } };
    }
    if (req.method === "POST" && (x = /^\/actions\/runs\/(\d+)\/(rerun-failed-jobs|cancel)$/.exec(r))) {
      const run = runs.find((c) => c.id * 10 === Number(x![1]))!;
      if (x[2] === "cancel") {
        Object.assign(run, { status: "completed", conclusion: q.cancelConcludes });
        return { status: 202, body: {} };
      }
      if (runs.some((c) => c.head_sha === run.head_sha && c.status !== "completed")) {
        return { status: 403, body: { message: "This workflow run is already running" } };
      }
      const again = { ...run, status: "queued", conclusion: null, readsLeft: 1 };
      if (q.rerunSkipsPending) Object.assign(again, { status: "completed", conclusion: run.outcome });
      if (q.rerunKeepsId) Object.assign(run, again);
      else runs.push({ ...again, id: ids++ });
      return { status: 201, body: {} };
    }
    return { status: 500, body: { message: `the fake does not know ${req.method} ${req.path}` } };
  };

  const gh = await fakeGitHub((req) => answer?.(req) ?? handle(req));
  const { clock } = fakeClock();
  const steps: (() => Promise<unknown>)[] = [];
  const ctx: Ctx = {
    repo: "o/r",
    run: "x",
    builder: rest(client(gh.url, "builder", "tb", []), "o/r"),
    reviewer: rest(client(gh.url, "reviewer", "tr", []), "o/r"),
    clock,
    time: { pollMs: 3000, minute: 60_000 },
    defer: (s) => {
      steps.push(s);
    },
    mint: async (app, scope) => {
      const res = await client(gh.url, app, "jwt", []).call("POST", "/app/installations/1/access_tokens", scope);
      const { token, ...grant } = res.body;
      return { rest: rest(client(gh.url, app, token, []), "o/r"), grant };
    },
    gitPush: async (branch, files, opts) => {
      const touchesWorkflow = Object.keys(files).some((p) => p.startsWith(".github/workflows/"));
      if (touchesWorkflow && !q.gitPushWorkflowAllowed) {
        return {
          exitCode: 1,
          output: "remote: refusing to allow a GitHub App to create or update workflow without `workflows` permission",
        };
      }
      if (!opts?.mergeMain) return { exitCode: 0, output: "Everything up-to-date" };
      const from = tip(branch);
      if (mergeMain(branch) === null) return { exitCode: 1, output: "CONFLICT: Automatic merge failed" };
      changed(branch, "gitMerge", from);
      return { exitCode: 0, output: `${from.sha.slice(0, 7)}..${tip(branch).sha.slice(0, 7)}  HEAD -> ${branch}` };
    },
  };
  const cleanup = async () => {
    for (const s of steps.reverse()) await s();
  };
  // Main moved by someone else, as a rehearsal moves it in the same sandbox.
  const advanceMain = (files: Files) => {
    refs.set("main", commit({ ...tip("main").files, ...files }, [tip("main").sha], null, null).sha);
  };
  return { ctx, gh, refs, pulls, runs, tip, advanceMain, cleanup, close: gh.close };
}
