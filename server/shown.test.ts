// What an agent wrote, wherever it is shown or sent (T371): `shown` (server/log.ts) cleans and cuts it for a failed
// attempt, an alert's attempts, an account's note, a line the Worker prints and the doctor's history; a request to
// GitHub and a commit message go through scrubJson and scrubText, their shape kept. Every place is given every
// disguised credential; then `shown` itself; then the guard that keeps a new place from being forgotten.
import { generateKeyPairSync } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi, type MockInstance } from "vitest";
import { sha } from "../core/test/fixture.ts";
import type { BuildResult, ChangedFile, Finding, FaultRow, ReviewResult, TicketId } from "../core/types.ts";
import { commitMessage } from "../runner/job.ts";
import { parseNote } from "./diagnose.ts";
import { boundAccountNote } from "./faults.ts";
import { AppAuth } from "./github/auth.ts";
import { formatFaultBody } from "./github/alerts.ts";
import { ticketHistory, type Text } from "./history.ts";
import { logError, shown } from "./log.ts";
import { DISGUISED, TOKEN, UNSEEN, type Disguised } from "./test/disguised.ts";
import { World } from "./test/world.ts";

// What nobody sees, dropped: a terminal's sequence whole, every control, format, surrogate, default-ignorable and
// separator character.
const seen = (s: string): string => s.replace(/\x1b\[[0-?]*[ -\/]*[@-~]|[\p{Cc}\p{Cf}\p{Cs}\p{DI}\u2028\u2029]/gu, "");

// Planted between words no credential pattern takes in: no space, so it also fits a reason's `<path>`.
const planted = (d: Disguised): string => `before/${d.text}/after`;

function expectNone(out: string, d: Disguised, where: string): void {
  for (const secret of d.secrets) {
    expect(out, `${d.kind} in ${where}`).not.toContain(secret);
    expect(seen(out), `${d.kind} in ${where}, unseen dropped`).not.toContain(secret);
  }
}

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 1024 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

// The body of a request to GitHub, as it is sent.
async function requested(body: unknown): Promise<string> {
  let raw = "";
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (String(input).endsWith("/access_tokens")) return Response.json({ token: "ghs_installation", expires_at: "2031-01-01T00:00:00Z" }, { status: 201 });
    raw = String(init?.body);
    return Response.json({}, { status: 201 });
  };
  const auth = new AppAuth({ appId: "1", installationId: "7", privateKeyPem: PEM }, { api: "https://api.example", clock: { now: () => Date.UTC(2030, 0, 1) }, fetch });
  await auth.request("POST", "/repos/o/r/issues/1/comments", body);
  return raw;
}

function fault(cls: FaultRow["class"], detail: FaultRow["detail"]): FaultRow {
  return {
    id: 9 as FaultRow["id"], class: cls, subject: "S", detail, raised_seq: 11 as FaultRow["raised_seq"], acked_seq: null, resolved_seq: null,
    notified_at: null, notify_count: 1, issue_number: null,
  };
}

let spy: MockInstance<typeof console.error>;
beforeEach(() => {
  spy = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => spy.mockRestore());

// Each place: what it shows or sends of a planted text, and the planted text's cleaned form in it.
const PLACES: readonly (readonly [place: string, show: (d: Disguised) => Promise<string> | string, expected: (d: Disguised) => string])[] = [
  ["a request to GitHub", async (d) => requested({ body: `a comment ${planted(d)}\n\tcode` }), (d) => JSON.stringify(`a comment before/${d.cleaned}/after\n\tcode`)],
  ["a commit message", (d) => commitMessage({ id: 1, title: planted(d), body: "", spec_hash: "h" }, 2), (d) => `T1: before/${d.cleaned}/after\n`],
  ["an account's note", (d) => boundAccountNote(`${planted(d)}\n\tcode`)!, (d) => `before/${d.cleaned}/after\n\tcode`],
  ["a failed attempt's reason", (d) => parseNote(`push: GitHub GET /${planted(d)}: 404\nmore`, null).reason!, (d) => `push: GitHub GET /before/${seen(d.cleaned)}/after: 404`],
  [
    "the attempts in an alert",
    (d) => formatFaultBody(fault("parked", { reason: "budget-env", attempts: [{ job: 3, failed_step: "push", reason: `push: GitHub GET /${planted(d)}: 404`, duration: planted(d), turns: 2 }] }), ""),
    (d) => `- J3 (push): \`push: GitHub GET /before/${seen(d.cleaned)}/after: 404\` (duration before/${seen(d.cleaned)}/after, turns 2)`,
  ],
  [
    "a line the Worker prints",
    (d) => {
      spy.mockClear();
      logError("here", new Error(`${planted(d)}\tthen`));
      return spy.mock.calls.map((c) => String(c[0])).join("\n");
    },
    (d) => `here: Error: before/${seen(d.cleaned)}/after then`,
  ],
];

describe("every place an agent's words are shown or sent", () => {
  const cases = PLACES.flatMap(([place, show, expected]) => DISGUISED.map((d) => [place, d.kind, show, expected, d] as const));
  test.each(cases)("%s: a %s is in nothing shown, also with every unseen character dropped", async (place, _, show, expected, d) => {
    const out = await show(d);
    expectNone(out, d, place);
    expect(out).toContain(expected(d));
  });

  test("the doctor's history: in a note, a finding and a path", async () => {
    const built = (note: string): BuildResult => ({ pushed: null, pr_number: null, failed_step: "model", note, usage: null, leak: false });
    const w = await new World().start(3);
    const report = async (t: TicketId, result: (head: string) => BuildResult | ReviewResult, diff: ChangedFile[] | null = null) => {
      const token = await w.lease(t);
      const j = w.state.jobs[w.ticket(t).job_id!]!;
      const a = await w.send("JobReported", { job: j.id, token, runner: j.runner_id!, observation: null, diff, result: result(j.head_at_lease!) }, `runner:${j.runner_id}`);
      expect(a.rejected).toBeNull();
    };
    for (const d of DISGUISED) {
      const t = await w.create();
      await w.approve(t);
      await report(t, () => built(`a note ${planted(d)}\r\nnext`));
      const [b] = ticketHistory(w.db, t).entries;
      const note: Text | null = b!.kind === "build" ? b!.note : null;
      expect(note).toBe(`a note before/${seen(d.cleaned)}/after\nnext`);
      expectNone(String(note), d, "a note");

      const r = await w.create();
      await w.approve(r);
      await w.lease(r);
      await w.push(r, sha(`head-${r}`));
      await w.ciPass(r);
      const findings: Finding[] = [{ path: `src/${planted(d)}\n.ts`, line: 1, text: `a finding ${planted(d)}\u2028next` }];
      await report(r, (head) => ({ sha: head, verdict: "changes", findings, failed_step: null, note: null, usage: null, leak: false }), [{ path: findings[0]!.path, lines: [1] }]);
      const e = ticketHistory(w.db, r).entries.at(-1)!;
      expect(e.kind === "review" && e.findings).toEqual([
        { path: `src/before/${seen(d.cleaned)}/after .ts`, line: 1, text: `a finding before/${seen(d.cleaned)}/after\nnext` },
      ]);
      expectNone(JSON.stringify(e), d, "a finding or a path");
    }
  });
});

describe("shown", () => {
  const BREAKS = new Set(["\v", "\f", "\r", "\x85", "\u2028", "\u2029"]);
  test.each(UNSEEN)("%s: kept with no line break; with one, a line break becomes it and anything else goes", (_, c) => {
    expect(shown(`a${c}b`, 100)).toEqual({ text: `a${c}b`, cut: 0 });
    expect(shown(`a${c}b`, 100, "\n")).toEqual({ text: BREAKS.has(c) ? "a\nb" : "ab", cut: 0 });
    expect(shown(`a${c}b`, 100, " ")).toEqual({ text: BREAKS.has(c) ? "a b" : "ab", cut: 0 });
  });

  test("a newline and CR LF are each one line break, a tab a space; with no line break all stay", () => {
    const s = "one\ntwo\r\nthree\tfour";
    expect(shown(s, 100).text).toBe(s);
    expect(shown(s, 100, "\n").text).toBe("one\ntwo\nthree four");
    expect(shown(s, 100, " ").text).toBe("one two three four");
  });

  test("scrubbed first: a credential disguised by what nobody sees is found before it goes", () => {
    for (const d of DISGUISED) {
      expect(shown(d.text, 100)).toEqual({ text: d.cleaned, cut: 0 });
      expect(shown(d.text, 100, " ")).toEqual({ text: seen(d.cleaned), cut: 0 });
    }
  });

  test("cut after it is cleaned: `cut` counts what is left out, and a key across the cut is still found", () => {
    expect(shown("abcdef", 6)).toEqual({ text: "abcdef", cut: 0 });
    expect(shown("abcdef", 4)).toEqual({ text: "abcd", cut: 2 });
    expect(shown("a\u200b\u200bbcdef", 4, "\n")).toEqual({ text: "abcd", cut: 2 });
    const head = "a".repeat(10);
    expect(shown(`${head} ${TOKEN} end`, 21)).toEqual({ text: `${head} [redacted]`, cut: 4 });
    expect(shown(`${head} ${TOKEN} end`, 15, " ")).toEqual({ text: `${head} [red`, cut: 10 });
  });

  test("an emoji at the cut is kept whole or left out; one joined from several shows as its parts", () => {
    expect(shown("aaa😀", 4)).toEqual({ text: "aaa", cut: 2 });
    expect(shown("aa😀b", 4)).toEqual({ text: "aa😀", cut: 1 });
    expect(shown("👩\u200d💻", 100, "\n")).toEqual({ text: "👩💻", cut: 0 });
    expect(shown("👩\u200d💻", 100)).toEqual({ text: "👩\u200d💻", cut: 0 });
  });
});

// The files of server/ that touch a note or a finding, not its tests, the simulation or the test helpers, and what each
// does with them. A new file that does fails here, and gets a row once what it shows of them goes through `shown`. The
// guard sees `.note`, `.findings` and `$.result.note` read in code, and `{ note }` or `{ findings }` taken apart or put
// together on one line; it cannot see one read under another name (`r[key]`), nor a new use in a file that is listed:
// that is for its review.
const TOUCHES: Readonly<Record<string, string>> = {
  "day.ts": "reads a failed job's note through parseNote (diagnose.ts), which shows its reason",
  "diagnose.ts": "a failed attempt's reason and duration: shown, one line",
  "do.ts": "reads a runner's account note for faults.ts, which bounds it with boundAccountNote",
  "door-api.ts": "takes an outside seat's findings and records them; shows none",
  "faults.ts": "an account's note, bounded by boundAccountNote, put in a fault's detail",
  "import.ts": "the owner's own note on a restore, made here from the export's prefix and seq",
  "github/alerts.ts": "an account's note through boundAccountNote, the attempts through diagnose.ts; posted through scrubJson",
  "github/calls.ts": "posts a review's findings on GitHub through scrubJson (github/auth.ts)",
  "history.ts": "the doctor's history: notes, findings and paths shown",
  "outside.ts": "an outside seat's findings, each through finding, handed to the day's answers",
  "owner.ts": "the owner's own halt note, and a failed job's note handed to day.ts",
  "runner-api.ts": "counts a review's findings; shows none",
  "store.ts": "hands a seat's findings to github/calls.ts",
};
const SERVER = new URL("./", import.meta.url);
const TOUCH = /[.$]\s*(?:note|findings)\b|\[\s*["'](?:note|findings)["']\s*\]|[{,]\s*(?:note|findings)\s*[,}]/;
// A pattern that names a control character other than a tab, a newline or a carriage return, a zero-width one by its
// number, or a class of them.
const CONTROL =
  /\\x[01][0-9a-f]|\\x7f|\\x85|\\u00[01][0-9a-f]|\\u\{0*[01]?[0-9a-f]\}|\\u\{?0*(?:200[b-f]|206[0-9a-f]|feff|ad|34f|fe0[0-9a-f]|3164)\}?|\\[pP]\{(?:C[cfs]?|DI|Default_Ignorable_Code_Point)\}/i;
const code = (line: string): string => (/^\s*(?:\/\/|\*|\/\*)/.test(line) ? "" : line.replace(/(?:^|\s)\/\/.*$/, ""));

function serverFiles(): string[] {
  return (readdirSync(SERVER, { recursive: true }) as string[])
    .map((f) => f.replaceAll("\\", "/"))
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !/^(?:sim|test)\//.test(f) && !f.includes("node_modules"))
    .sort();
}
const lines = (f: string): string[] => readFileSync(new URL(f, SERVER), "utf8").split("\n").map(code);

test("the files of server/ that touch a note or a finding are those listed, each with what it does with them", () => {
  const touching = serverFiles().filter((f) => lines(f).some((l) => TOUCH.test(l)));
  expect(touching).toEqual(Object.keys(TOUCHES).sort());
});

test("only log.ts has a pattern for control characters", () => {
  expect(serverFiles().filter((f) => lines(f).some((l) => CONTROL.test(l)))).toEqual(["log.ts"]);
  expect(CONTROL.test(String.raw`s.replace(/[\x00-\x1f]/g, "")`)).toBe(true);
  expect(TOUCH.test("const n = r.note;")).toBe(true);
  expect(TOUCH.test("const { note } = r;")).toBe(true);
  expect(TOUCH.test("rows.map(({ id, findings }) => findings)")).toBe(true);
  expect(CONTROL.test(String.raw`s.replace(/[\u200b-\u200f]/g, "")`)).toBe(true);
  expect(CONTROL.test(String.raw`s.replace(/\u{FEFF}|\p{DI}/gu, "")`)).toBe(true);
});
