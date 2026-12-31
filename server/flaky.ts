// The files in which CI failed and then passed on the same commit of a ticket's pull request (T444):
// the log's evidence for the alarm `flaky-test` (server/faults.ts). No test runs twice for it.
import type { Seq, Sha, TicketId, Ts } from "../core/types.ts";
import type { FlakyFile } from "./faults.ts";
import { FAILED_IN_MAX, SOURCE_FILE } from "./github/ci.ts";
import type { Sql } from "./sql.ts";

export const FLAKY_MS = 7 * 24 * 3_600_000;
export const FLAKY_READINGS = 100;
// The words of the index `ci_failures` (schema.sql): the read uses it only with the same.
export const CI_FAILED = "kind = 'PrObserved' AND rejected IS NULL AND json_extract(payload, '$.ci.state') = 'fail'";

function named(failedIn: unknown): string[] {
  const paths: unknown = typeof failedIn === "string" ? JSON.parse(failedIn) : null;
  return Array.isArray(paths) ? paths.filter((p): p is string => typeof p === "string" && SOURCE_FILE.test(p)).slice(0, FAILED_IN_MAX) : [];
}

// Each file named by a failed reading of the last week whose commit a later reading of the same ticket saw pass:
// its newest such failure, with the first pass after it. Sorted by file.
export function flakyFiles(db: Sql, now: Ts): FlakyFile[] {
  // `ORDER BY ts DESC, seq DESC` is the index's order; with `ORDER BY seq` SQLite scans the whole log.
  const failed = db.exec(
    `SELECT seq, ticket_id, json_extract(payload, '$.ci.sha') AS sha,
            CASE WHEN json_type(payload, '$.ci.failed_in') = 'array' THEN json_extract(payload, '$.ci.failed_in') END AS failed_in
     FROM events WHERE ${CI_FAILED} AND ts >= ? ORDER BY ts DESC, seq DESC LIMIT ${FLAKY_READINGS}`,
    [now - FLAKY_MS],
  );
  const found = new Map<string, FlakyFile>();
  for (const r of failed) {
    const files = named(r.failed_in).filter((file) => !found.has(file));
    if (files.length === 0 || typeof r.ticket_id !== "number" || typeof r.sha !== "string") continue;
    const passed = db.exec(
      `SELECT seq FROM events WHERE ticket_id = ? AND seq > ? AND kind = 'PrObserved' AND rejected IS NULL
         AND json_extract(payload, '$.ci.sha') = ? AND json_extract(payload, '$.ci.state') = 'pass' ORDER BY seq LIMIT 1`,
      [r.ticket_id, r.seq as Seq, r.sha],
    )[0];
    if (passed === undefined) continue;
    for (const file of files) found.set(file, { file, ticket: r.ticket_id as TicketId, sha: r.sha as Sha, failed: r.seq as Seq, passed: passed.seq as Seq });
  }
  return [...found.values()].sort((a, b) => (a.file < b.file ? -1 : 1));
}
