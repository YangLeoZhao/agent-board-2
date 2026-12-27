// A fake of Devin's v3 sessions API for the adapter's tests (runner/devin.ts):
// the calls the adapter makes, answered from a script. Each GET of the session
// plays the next step of `plan` (the last one repeats); a step may first push
// to the scratch branch as Devin would. A session that names no branch (the
// adapter's quota session) plays instead its own step of `asks`: the first such
// session the first step, and so on (the last one repeats). No test reaches the real API.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { onTestFinished } from "vitest";
import { git, type World } from "./world.ts";

export const ORG = "org-test";
// Shaped like a real key so the searches have something to find; it opens nothing.
export const KEY = "cog_fake0000test0000key0000for0000tests0000";

export interface Step {
  status?: string; // running by default
  detail?: string | null;
  output?: Record<string, unknown> | null;
  // What to push to the scratch branch first: files to commit, a commit not on
  // the start, a submodule, main merged with its conflicts committed as they are,
  // or `mode`: src/a.ts made executable and nothing else.
  push?: Record<string, string | null> | "orphan" | "gitlink" | "merge-main" | "merge-unrelated" | "mode";
  message?: string; // that commit's message
}

export interface Session {
  session_id: string;
  status: string;
  status_detail: string | null;
  tags: string[];
  structured_output: Record<string, unknown> | null;
}

export class FakeDevin {
  url = "";
  plan: Step[] = [{ detail: "finished", output: { outcome: "no-change", note: "Nothing to do." } }];
  asks: Step[] = [{ detail: "finished" }]; // how each session that names no branch ends
  askedAt: number[] = []; // when each such session was created (Date.now)
  sessions = new Map<string, Session>();
  created: Record<string, unknown>[] = [];
  scratchAtCreate: (string | null)[] = [];
  messages: string[] = [];
  deleted: string[] = [];
  auth = new Set<string>();
  lastMessage = "my last message";
  glitches: { status: number; body: string }[] = []; // answers to the next session reads, in place of the session
  slowReads: number[] = []; // milliseconds the next session reads wait before they answer
  createFails: number[] = []; // statuses for the next creates
  createDrops = 0; // creates that make the session, then answer 502
  failListsAfterCreate: number[] = []; // statuses for the session-list reads that follow a create
  hideCreatedReads = 0; // session-list reads after a create that do not yet show the created sessions
  listPages = 1; // pages the session list answers; the sessions are on the first
  deleteConflicts = 0; // DELETEs answered 409 first
  deleteFails: number[] = []; // statuses for the next DELETEs
  onDelete = () => {}; // called as a DELETE ends a session
  creates = 0; // create requests, failed ones included
  lists = 0; // session-list reads, failed ones included
  private step = 0;
  private readonly branches = new Map<string, string | null>();
  private readonly askOf = new Map<string, number>();
  private readonly w: World;

  constructor(w: World) {
    this.w = w;
  }

  async serve(): Promise<void> {
    const server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    server.unref();
    this.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    onTestFinished(() => {
      server.closeAllConnections();
      server.close();
    });
  }

  // A session left by an earlier run of the adapter.
  leftOver(id: string, status: string, tags: string[]): void {
    this.sessions.set(id, { session_id: id, status, status_detail: null, tags, structured_output: null });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body = "";
    for await (const chunk of req) body += chunk;
    this.auth.add(req.headers.authorization ?? "");
    const send = (status: number, v?: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(v ?? {}));
    };
    if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { title: "Unauthorized", status: 401 });
    const u = new URL(req.url ?? "/", this.url);
    const base = `/v3/organizations/${ORG}/sessions`;
    if (!u.pathname.startsWith(base)) return send(404);
    const rest = u.pathname.slice(base.length).split("/").filter((p) => p !== "");
    if (rest.length === 0 && req.method === "POST") {
      this.creates++;
      const fail = this.createFails.shift();
      if (fail !== undefined) return send(fail, { title: "busy", status: fail });
      const b = JSON.parse(body) as Record<string, unknown>;
      this.created.push(b);
      const id = `devin-${this.created.length}`;
      const branch = scratch(b);
      this.branches.set(id, branch);
      if (branch === null) {
        this.askOf.set(id, this.askedAt.length);
        this.askedAt.push(Date.now());
      }
      this.scratchAtCreate.push(branch === null ? null : this.w.head(branch));
      this.sessions.set(id, { session_id: id, status: "new", status_detail: null, tags: b.tags as string[], structured_output: null });
      if (this.createDrops > 0 && this.createDrops--) return send(502, { title: "Bad Gateway", status: 502 });
      return send(200, { ...this.sessions.get(id), url: `https://app.devin.ai/sessions/${id}` });
    }
    if (rest.length === 0 && req.method === "GET") {
      this.lists++;
      const fail = this.creates > 0 ? this.failListsAfterCreate.shift() : undefined;
      if (fail !== undefined) return send(fail, { title: "failed", status: fail });
      const hide = this.creates > 0 && this.hideCreatedReads > 0 && this.hideCreatedReads-- > 0;
      const tag = u.searchParams.get("tags");
      const page = Number(u.searchParams.get("after") ?? 0);
      const items = page > 0 ? [] : [...this.sessions.values()].filter((s) => (tag === null || s.tags.includes(tag)) && !(hide && /^devin-\d+$/.test(s.session_id)));
      const more = page + 1 < this.listPages;
      return send(200, { items, has_next_page: more, end_cursor: more ? String(page + 1) : null });
    }
    const s = this.sessions.get(rest[0]!);
    if (s === undefined) return send(404);
    const deleteFail = rest.length === 1 && req.method === "DELETE" ? this.deleteFails.shift() : undefined;
    if (deleteFail !== undefined) return send(deleteFail, { title: "failed", status: deleteFail });
    if (rest.length === 1 && req.method === "DELETE" && this.deleteConflicts > 0) {
      this.deleteConflicts--;
      return send(409, { title: "Conflict", status: 409 });
    }
    if (rest.length === 1 && req.method === "DELETE") {
      this.onDelete();
      this.deleted.push(s.session_id);
      s.status = "exit";
      return send(200, s);
    }
    const glitch = rest.length === 1 && req.method === "GET" ? this.glitches.shift() : undefined;
    if (glitch !== undefined) {
      res.writeHead(glitch.status, { "content-type": "application/json" });
      return void res.end(glitch.body);
    }
    if (rest.length === 1 && req.method === "GET") {
      const slow = this.slowReads.shift();
      if (slow !== undefined) await new Promise((r) => setTimeout(r, slow));
      if (s.status !== "exit") this.play(s);
      return send(200, s);
    }
    if (rest[1] === "messages" && req.method === "POST") {
      this.messages.push((JSON.parse(body) as { message: string }).message);
      return send(200, s);
    }
    if (rest[1] === "messages" && req.method === "GET") {
      return send(200, { items: [{ event_id: "e1", source: "user", message: "the prompt", created_at: 1 }, { event_id: "e2", source: "devin", message: this.lastMessage, created_at: 2 }], has_next_page: false });
    }
    send(404);
  }

  private play(s: Session): void {
    const ask = this.askOf.get(s.session_id);
    if (ask !== undefined) {
      const step = this.asks[Math.min(ask, this.asks.length - 1)]!;
      return void Object.assign(s, { status: step.status ?? "running", status_detail: step.detail ?? null, structured_output: step.output ?? null });
    }
    const step = this.plan[Math.min(this.step, this.plan.length - 1)]!;
    const fresh = this.step++ < this.plan.length;
    const branch = this.branches.get(s.session_id) ?? scratch(this.created.at(-1)!)!;
    if (!fresh) {
      // a step played again pushes nothing more
    } else if (step.push === "orphan") {
      git(this.w.seed, "checkout", "-q", "--orphan", `orphan-${this.step}`);
      this.w.commit(branch, { "src/x.ts": "rewritten\n" }, "rewritten");
    } else if (step.push !== undefined) {
      git(this.w.seed, "fetch", "-q", "origin", `refs/heads/${branch}`, "refs/heads/main");
      git(this.w.seed, "checkout", "-q", "-B", branch, `origin/${branch}`);
      if (step.push === "gitlink") {
        git(this.w.seed, "update-index", "--add", "--cacheinfo", `160000,${this.w.main_sha},vendor/lib`);
        git(this.w.seed, "commit", "-q", "-m", "a submodule");
        git(this.w.seed, "push", "-q", "-f", "origin", `HEAD:refs/heads/${branch}`);
      } else if (step.push === "mode") {
        git(this.w.seed, "update-index", "--chmod=+x", "src/a.ts");
        git(this.w.seed, "commit", "-q", "-m", "a mode");
        git(this.w.seed, "push", "-q", "-f", "origin", `HEAD:refs/heads/${branch}`);
      } else if (step.push === "merge-unrelated") {
        git(this.w.seed, "checkout", "-q", "--orphan", "unrelated");
        git(this.w.seed, "rm", "-rq", "--cached", ".");
        git(this.w.seed, "clean", "-fdq");
        this.w.commit("unrelated", { "other/x.txt": "x\n" }, "unrelated");
        git(this.w.seed, "checkout", "-q", branch);
        git(this.w.seed, "merge", "-q", "--allow-unrelated-histories", "-m", "merge unrelated", "unrelated");
        git(this.w.seed, "push", "-q", "-f", "origin", `HEAD:refs/heads/${branch}`);
      } else if (step.push === "merge-main") {
        try {
          git(this.w.seed, "merge", "-q", "--no-ff", "-m", "merge main", "origin/main");
        } catch {
          git(this.w.seed, "add", "-A");
          git(this.w.seed, "commit", "-q", "-m", "merge main, conflicts as they are");
        }
        git(this.w.seed, "push", "-q", "-f", "origin", `HEAD:refs/heads/${branch}`);
      } else this.w.commit(branch, step.push, step.message ?? "Devin's commit");
    }
    Object.assign(s, { status: step.status ?? "running", status_detail: step.detail ?? null, structured_output: step.output ?? null });
  }
}

// The branch the prompt tells him to work on, or null for a prompt that names none.
function scratch(created: Record<string, unknown>): string | null {
  return /(?:Work on the branch `|The change is the branch )([^` ]+)/.exec(String(created.prompt))?.[1] ?? null;
}
