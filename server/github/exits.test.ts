// What leaves the server for GitHub, the public repository and its alerts, is cleaned by the rule a log line is
// (server/log.ts scrubText): every request goes through AppAuth, and every string of its body loses what looks
// like a credential, the rest posted as it was. And no file of the server but the three that do now reaches out.
import { generateKeyPairSync } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { FAULT_CLASSES, type FaultRow, type Finding, type JobId, type Sha } from "../../core/types.ts";
import { MODEL_ACCOUNT_NOTE_MAX, boundAccountNote } from "../faults.ts";
import { DISGUISED } from "../test/disguised.ts";
import { AppAuth } from "./auth.ts";
import { GitHubAlerts, alertTitle } from "./alerts.ts";
import { GitHubAdapter } from "./calls.ts";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 1024 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString().trim();
const PEM_LINES = PEM.split("\n");
const PEM_BODY = PEM_LINES.filter((l) => !l.startsWith("-----"));
// A key whose end was not pasted: its first line and its full lines, joined by a written `\n`.
const CUT = PEM_LINES.filter((l) => l.startsWith("-----BEGIN") || l.length === 64).join("\\n");
const JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJvd25lciJ9.c2lnbmF0dXJlLXBhcnQ";

interface Plant {
  readonly kind: string;
  readonly text: string; // what is planted
  readonly secrets: readonly string[]; // what must be in nothing posted
  readonly cleaned: string; // what is posted in its place
}

// One of each kind the rule knows, and three disguised by characters nobody sees.
const PLANTS: readonly Plant[] = [
  { kind: "GitHub token", text: `ghs_${"A1b2".repeat(10)}`, secrets: [`ghs_${"A1b2".repeat(10)}`], cleaned: "[redacted]" },
  { kind: "fine-grained token", text: `github_pat_${"x9Y".repeat(10)}`, secrets: [`github_pat_${"x9Y".repeat(10)}`], cleaned: "[redacted]" },
  { kind: "Anthropic key", text: `sk-ant-api03-${"Zq7_".repeat(8)}`, secrets: [`sk-ant-api03-${"Zq7_".repeat(8)}`], cleaned: "[redacted]" },
  { kind: "Bearer", text: `Bearer ${"tok3n".repeat(5)}`, secrets: ["tok3n".repeat(5)], cleaned: "Bearer [redacted]" },
  { kind: "Basic", text: "Basic dXNlcjpwYXNzd29yZA==", secrets: ["dXNlcjpwYXNzd29yZA=="], cleaned: "Basic [redacted]" },
  { kind: "JWT", text: JWT, secrets: [JWT, "c2lnbmF0dXJlLXBhcnQ"], cleaned: "[redacted]" },
  {
    kind: "x-access-token",
    text: `https://x-access-token:${"s3cr3t".repeat(4)}@github.com/o/r.git`,
    secrets: ["s3cr3t".repeat(4)],
    cleaned: "https://x-access-token:[redacted]@github.com/o/r.git",
  },
  { kind: "email", text: "owner.person@example.org", secrets: ["owner.person", "example.org"], cleaned: "[redacted]" },
  { kind: "private key", text: PEM, secrets: ["PRIVATE KEY", ...PEM_BODY], cleaned: "[redacted]" },
  { kind: "private key with no end", text: CUT, secrets: ["PRIVATE KEY", ...PEM_BODY.filter((l) => l.length === 64)], cleaned: "[redacted]" },
  ...DISGUISED,
];

interface Sent {
  readonly method: string;
  readonly path: string;
  readonly raw: string | null; // the body as sent
}

// A GitHub that answers what these posts need, and keeps every request.
function github(answer: (method: string, path: string) => unknown): { sent: Sent[]; auth: AppAuth } {
  const sent: Sent[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    sent.push({ method, path: `${url.pathname}${url.search}`, raw: typeof init?.body === "string" ? init.body : null });
    if (url.pathname.endsWith("/access_tokens")) return Response.json({ token: "ghs_installation", expires_at: "2031-01-01T00:00:00Z" }, { status: 201 });
    const body = answer(method, url.pathname);
    return Response.json(body, { status: method === "POST" ? 201 : 200 });
  };
  const auth = new AppAuth({ appId: "1", installationId: "7", privateKeyPem: PEM }, { api: "https://api.example", clock: { now: () => Date.UTC(2030, 0, 1) }, fetch });
  return { sent, auth };
}

const bodies = (sent: readonly Sent[]): Sent[] => sent.filter((s) => s.raw !== null && !s.path.endsWith("/access_tokens"));

function expectNoSecret(sent: readonly Sent[], p: Plant): void {
  const posted = bodies(sent);
  expect(posted.length).toBeGreaterThan(0);
  for (const s of posted) for (const secret of p.secrets) expect(s.raw, `${p.kind} in ${s.method} ${s.path}`).not.toContain(secret);
}

describe("a review's findings, posted through GitHubAdapter.postStatus", () => {
  const post = async (seat: "claude" | "instinct", p: Plant, i: number) => {
    const { sent, auth } = github((method) => (method === "GET" ? [] : { id: 1 }));
    const findings: Finding[] = [
      { path: `docs/p${i} ${p.text} n${i}.md`, line: 12, text: `before-${i} ${p.text} after-${i}` },
      { path: "src/plain.ts", line: null, text: "nothing to hide here" },
    ];
    const adapter = new GitHubAdapter({
      owner: "o", repo: "r", requiredChecks: ["ci"], builderAuth: auth, reviewerAuth: auth, reviewerLogin: "reviewer[bot]",
      prNumberForTicket: () => 42,
      reviewFindings: () => ({ seat, findings }),
    });
    await adapter.postStatus({ ticket: 1, sha: "b".repeat(40) as Sha, phase: "build", review_job: 7 as JobId });
    return sent;
  };

  for (const seat of ["claude", "instinct"] as const) {
    test.each(PLANTS.map((p, i) => [p.kind, p, i] as const))(`of the ${seat === "claude" ? "factory's reviewer" : "outside seat"}: a %s in a path and a text is in nothing posted, the rest is`, async (_, p, i) => {
      const sent = await post(seat, p, i);
      expectNoSecret(sent, p);
      const comment = bodies(sent).find((s) => s.path === "/repos/o/r/issues/42/comments");
      const text = (JSON.parse(comment!.raw!) as { body: string }).body;
      const path = `docs/p${i} ${p.cleaned} n${i}.md`;
      expect(text).toContain(seat === "claude" ? `\`${path}:12\`` : `${path}:12\n`);
      expect(text).toContain(`before-${i} ${p.cleaned} after-${i}`);
      expect(text).toContain("src/plain.ts");
      expect(text).toContain("nothing to hide here");
      expect(text).toContain("<!-- factory:review-job:7 -->");
    });
  }
});

// Every string an alert's body is made of holds a plant: its subject, each structured key, the account's note,
// and the attempts' steps.
const STRUCTURED = [
  "ticket", "parent", "fix", "doctor", "proposal", "cause", "reason", "invariant", "event", "job", "runner", "effect", "kind", "code", "pr",
  "merge_sha", "phase", "runner_config_hash", "server_config_hash", "job_config_hash", "runner_protocol", "server_protocol", "runner_version",
  "server_commit", "error", "ms", "rows_read", "statement", "waiting",
];

function planted(cls: FaultRow["class"], p: Plant, i: number, stage: "raised" | "repeated" | "resolved"): FaultRow {
  const detail: FaultRow["detail"] = {};
  for (const k of STRUCTURED) detail[k] = `${k}-${i} ${p.text} ${k}-end`;
  if (cls === "parked") detail.reason = "budget-env";
  const attempts = [{ job: 3, failed_step: `step-${i} ${p.text}`, reason: null, duration: null, turns: 2 }];
  detail.attempts = attempts;
  detail.tickets = [{ ticket: 4, attempts }];
  detail.note = `note-${i} ${p.text} note-end`;
  return {
    id: 9 as FaultRow["id"], class: cls, subject: `S${i} ${p.text} E${i}`, detail, raised_seq: 11 as FaultRow["raised_seq"],
    acked_seq: null, resolved_seq: stage === "resolved" ? (12 as FaultRow["raised_seq"]) : null, notified_at: null, notify_count: 1,
    issue_number: stage === "raised" ? null : 5,
  };
}

describe("an alert of every class, through GitHubAlerts", () => {
  const cases = FAULT_CLASSES.flatMap((cls) => PLANTS.map((p, i) => [cls, p.kind, p, i] as const));
  test.each(cases)("%s: a %s in its subject and every text, raised, repeated and resolved, is in nothing posted", async (cls, _, p, i) => {
    const subject = `S${i} ${p.cleaned} E${i}`;
    for (const stage of ["raised", "repeated", "resolved"] as const) {
      const { sent, auth } = github((method, path) => (method === "GET" ? (path.endsWith("/issues") ? [] : { number: 5, state: "open" }) : { number: 5 }));
      await new GitHubAlerts({ auth, repo: "owner/alerts", mention: "someone", botLogin: "reviewer[bot]" }).notify(planted(cls, p, i, stage));
      expectNoSecret(sent, p);
      const posted = bodies(sent).map((s) => JSON.parse(s.raw!) as { title?: string; body?: string; state?: string });
      if (stage === "raised") {
        expect(posted).toHaveLength(1);
        expect(posted[0]!.title).toBe(alertTitle({ class: cls, subject }));
        const body = posted[0]!.body!;
        expect(body).toContain(`- subject: \`${subject}\``);
        for (const k of STRUCTURED) if (!(cls === "parked" && k === "reason")) expect(body).toContain(`- ${k}: \`${k}-${i} ${p.cleaned} ${k}-end\``);
        if (cls === "model-account") expect(body).toContain(`note-${i} ${p.cleaned} note-end`);
      } else {
        expect(posted.map((b) => b.body ?? b.state)[0]).toContain(`\`${subject}\``);
        if (stage === "resolved") expect(posted.at(-1)).toEqual({ state: "closed" });
      }
    }
  });
});

test("an account's note is scrubbed, then cut to its bound: no part of a key across the bound is left", () => {
  for (const p of PLANTS) {
    const head = "n".repeat(MODEL_ACCOUNT_NOTE_MAX - 12);
    const note = boundAccountNote(`${head} ${p.text} the rest of the note`)!;
    expect(note.length).toBeLessThanOrEqual(MODEL_ACCOUNT_NOTE_MAX);
    expect(note).toBe(`${head} ${p.cleaned} the rest of the note`.slice(0, MODEL_ACCOUNT_NOTE_MAX));
    for (const secret of p.secrets) expect(note).not.toContain(secret.slice(0, 8));
  }
  // A key just inside the bound: cut first, its first line is cut short and looks like no key.
  const head = "n".repeat(MODEL_ACCOUNT_NOTE_MAX - 10);
  expect(boundAccountNote(`${head}${PEM}`)).toBe(`${head}[redacted]`);
  const spaced = `${"n".repeat(MODEL_ACCOUNT_NOTE_MAX - 11)} `;
  expect(boundAccountNote(`${spaced}ghs_${"A1b2".repeat(10)}`)).toBe(`${spaced}[redacted]`);
});

test("what is no text is posted as it was; every string at any depth, a key too, is scrubbed", async () => {
  const { sent, auth } = github(() => ({}));
  const token = `ghp_${"q".repeat(36)}`;
  const body = {
    n: 3, f: 1.5, yes: true, no: false, none: null, sha: "c".repeat(40), labels: ["alert", `a ${token}`, 7, null, [`deep ${PEM}`]],
    nested: { list: [{ text: `x owner@example.org y`, line: 0 }], [`k ${token}`]: "v" },
  };
  await auth.request("POST", "/repos/o/r/issues", body);
  const [posted] = bodies(sent);
  expect(JSON.parse(posted!.raw!)).toEqual({
    n: 3, f: 1.5, yes: true, no: false, none: null, sha: "c".repeat(40), labels: ["alert", "a [redacted]", 7, null, ["deep [redacted]"]],
    nested: { list: [{ text: "x [redacted] y", line: 0 }], "k [redacted]": "v" },
  });
  await auth.request("GET", "/repos/o/r/issues");
  expect(sent.at(-1)!.raw).toBeNull();
});

// The ways out of the server: the platform's fetch, called or handed on, and a socket. The simulation and the
// test helpers are not the server (as in server/clock.test.ts); a comment is no way out.
const SERVER = new URL("../", import.meta.url);
const WAY_OUT = new RegExp([
  // Called (not a method's own definition, whose brackets open on a typed parameter), or handed on as a value.
  String.raw`(?<![\w$.]|typeof\s+)fetch(?=\s*(?:\((?!\s*(?:\)\s*:|[\w$]+\??\s*:))|[,;)\]}]|$))`,
  String.raw`\b(?:globalThis|self|window)\s*(?:\.\s*fetch\b|\[\s*["']fetch["'])`,
  String.raw`(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)["'](?:node:)?(?:net|tls|http|https|http2|dgram)["']`,
  String.raw`["'](?:cloudflare:sockets|undici|ws)["']`,
  String.raw`\bnew\s+(?:WebSocket|XMLHttpRequest|EventSource)\b|\bsendBeacon\b`,
].join("|"));
const code = (line: string): string => (/^\s*(?:\/\/|\*|\/\*)/.test(line) ? "" : line.replace(/(?:^|\s)\/\/.*$/, ""));

test("of the files of server/, only github/auth.ts, health-worker.ts and prod/bindings.ts call the platform's fetch or open a socket", () => {
  const walk = (dir: URL): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? (["test", "sim"].includes(e.name) && dir.href === SERVER.href ? [] : walk(new URL(`${e.name}/`, dir)).map((f) => `${e.name}/${f}`)) : [e.name]);
  const files = walk(SERVER).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.endsWith(".d.ts"));
  expect(files).toEqual(expect.arrayContaining(["do.ts", "worker.ts", "github/calls.ts", "github/alerts.ts", "prod/wiring.ts"]));
  const out = files.filter((f) => readFileSync(new URL(f, SERVER), "utf8").split("\n").some((l) => WAY_OUT.test(code(l))));
  expect(out.sort()).toEqual(["github/auth.ts", "health-worker.ts", "prod/bindings.ts"]);
});

test("the search for a way out finds what it looks for, and not a method, a property or a type of that name", () => {
  for (const line of [
    "  const res = await fetch(url, init);", "return fetch(`${base}/x`)", "const get = cfg.get ?? fetch;", "keys(() => accessKeys(issuer, fetch))",
    "const { fetch } = globalThis;", "globalThis.fetch(url)", "self['fetch'](u)", 'import { connect } from "node:net";', "import net from 'net';",
    'const tls = await import("node:tls");', 'import { connect } from "cloudflare:sockets";', 'import { request } from "node:https";',
    "const ws = new WebSocket(url);", "navigator.sendBeacon(u, b);",
  ]) expect(WAY_OUT.test(code(line)), line).toBe(true);
  for (const line of [
    "readonly fetch?: typeof fetch;", "get: typeof fetch", "  async fetch(req: Request, env: E): Promise<Response> {", "fetch(): Promise<void>;",
    "fetch: async (req: Request) => page(req),", "env.FACTORY.fetch(req)", "const { fetch?: unknown } = v;", "// Every call uses AppAuth (fetch + timeout).",
    " * over `fetch`, with a deadline", 'note: "clone: git fetch failed",', "prefetch(x)", 'import { createHash } from "node:crypto";',
  ]) expect(WAY_OUT.test(code(line)), line).toBe(false);
});
