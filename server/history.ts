// What the builds and reviews of a ticket reported since its approval, or the machine's retry of it (T333): for the
// doctor's /doctor/parked only, never a checker's list. Its notes, paths and findings' texts are what agents wrote,
// a seat's from outside the factory (`untrusted`): each loses its control and invisible characters but the newline (a
// path, the newline too), then what looks like a credential (`scrubText`), then its end, in that order, so that a
// key split by a hidden character or by the cut is still found. A text cut is `{ text, cut }`: `cut` characters were
// left out. A failed session's raw output, after `last stdout:` (runner/agent.ts), is no note: it is left out.
import type { RunnerId, Seat, Sha, TicketId, Verdict } from "../core/types.ts";
import { attemptStart } from "./diagnose.ts";
import { scrubText } from "./log.ts";
import { iso } from "./outside.ts";
import type { Sql, SqlRow } from "./sql.ts";

export const ENTRIES_MAX = 12;
export const HISTORY_MAX = 20_000; // characters of the entries' JSON, but the newest entry always
export const NOTE_CHARS = 2_000;
export const FINDING_CHARS = 1_000;
const PATH_CHARS = 240;
const UNTRUSTED = ["note", "path", "text"] as const;

export type Text = string | { readonly text: string; readonly cut: number };

interface Entry {
  readonly at: string;
  readonly job: number;
  readonly runner: RunnerId;
  readonly step: string | null; // the step that failed
}
export interface BuildEntry extends Entry {
  readonly kind: "build";
  readonly outcome: "pushed" | "no-change" | "failed";
  readonly head: Sha | null; // what it pushed
  readonly note: Text | null;
}
export interface ReviewEntry extends Entry {
  readonly kind: "review";
  readonly by: "factory" | Seat;
  readonly verdict: Verdict | null;
  readonly head: Sha | null; // the commit it is of
  readonly findings: readonly { readonly path: Text; readonly line: number | null; readonly text: Text }[];
}
export interface History {
  readonly untrusted: typeof UNTRUSTED;
  readonly entries: readonly (BuildEntry | ReviewEntry)[]; // the oldest first
  readonly left_out: number; // older entries not given
}

// The reports that count, of the ticket's builds and reviews: an outside reviewer's that does not (OutsideReviewed) is none.
const OF_TICKET = "e.ticket_id = ? AND e.seq > ? AND e.kind IN ('JobReported', 'SeatReported') AND e.rejected IS NULL";
const NEWEST = `SELECT e.ts, e.kind, j.kind AS job_kind, j.seat,
    json_extract(e.payload, '$.job') AS job,
    json_extract(e.payload, '$.runner') AS runner,
    json_extract(e.payload, '$.result.failed_step') AS step,
    json_extract(e.payload, '$.result.pushed') AS pushed,
    json_extract(e.payload, '$.result.note') AS note,
    CASE e.kind WHEN 'SeatReported' THEN json_extract(e.payload, '$.head') ELSE json_extract(e.payload, '$.result.sha') END AS head,
    CASE e.kind WHEN 'SeatReported' THEN json_extract(e.payload, '$.verdict') ELSE json_extract(e.payload, '$.result.verdict') END AS verdict,
    CASE e.kind WHEN 'SeatReported' THEN json_extract(e.payload, '$.findings') ELSE json_extract(e.payload, '$.result.findings') END AS findings
  FROM events AS e JOIN jobs AS j ON j.id = json_extract(e.payload, '$.job')
  WHERE ${OF_TICKET} ORDER BY e.seq DESC LIMIT ${ENTRIES_MAX}`;
const COUNT = `SELECT count(*) AS n FROM events AS e WHERE ${OF_TICKET}`;

export function ticketHistory(db: Sql, ticket: TicketId): History {
  const since = attemptStart(db, ticket);
  const total = db.exec(COUNT, [ticket, since])[0]!.n as number;
  const entries: (BuildEntry | ReviewEntry)[] = [];
  let size = 2; // the brackets
  for (const r of db.exec(NEWEST, [ticket, since])) {
    const e = entryOf(r);
    const n = JSON.stringify(e).length + (entries.length === 0 ? 0 : 1);
    if (entries.length > 0 && size + n > HISTORY_MAX) break;
    entries.push(e);
    size += n;
  }
  return { untrusted: UNTRUSTED, entries: entries.reverse(), left_out: total - entries.length };
}

function entryOf(r: SqlRow): BuildEntry | ReviewEntry {
  const base = { at: iso(r.ts as number), job: r.job as number, runner: r.runner as RunnerId, step: str(r.step) };
  if (r.job_kind === "build") {
    const outcome = base.step !== null ? "failed" : r.pushed !== null ? "pushed" : "no-change";
    return { kind: "build", ...base, outcome, head: str(r.pushed), note: noteOf(str(r.note)) };
  }
  const found: unknown = typeof r.findings === "string" ? JSON.parse(r.findings) : [];
  const findings = (Array.isArray(found) ? found : []).map((f: Record<string, unknown>) => ({
    path: plain(String(f.path ?? ""), PATH_CHARS, LINE_HIDDEN),
    line: typeof f.line === "number" ? f.line : null,
    text: plain(String(f.text ?? ""), FINDING_CHARS, HIDDEN),
  }));
  return {
    kind: "review", ...base, by: r.kind === "SeatReported" ? (r.seat as Seat) : "factory",
    verdict: str(r.verdict) as Verdict | null, head: str(r.head), findings,
  };
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

function noteOf(note: string | null): Text | null {
  if (note === null) return null;
  const raw = /(?:^|\n)last stdout:/.exec(note);
  const own = plain(raw === null ? note : note.slice(0, raw.index).trimEnd(), NOTE_CHARS, HIDDEN);
  return own === "" ? null : own;
}

// Control, format (zero-width, bidirectional), lone surrogate and line or paragraph separator characters.
const HIDDEN = /(?!\n)[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;
const LINE_HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;

function plain(s: string, max: number, hidden: RegExp): Text {
  const text = scrubText(s.replace(hidden, ""));
  if (text.length <= max) return text;
  const high = text.charCodeAt(max - 1);
  const end = high >= 0xd800 && high <= 0xdbff ? max - 1 : max; // not half an emoji
  return { text: text.slice(0, end), cut: text.length - end };
}
