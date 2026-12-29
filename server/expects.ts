// What a ticket expects of main (core/types.ts Expect), looked at as the first build of an approval is about to be
// leased (server/runner-api.ts grant): a ticket main does not fit is stopped by the server before a build is spent, and
// goes back to the owner with what main lacks.
import type { EventPayloads, Expect, JobRow, Sha, TicketRow } from "../core/types.ts";
import { shown } from "./log.ts";
import type { Sql } from "./sql.ts";

// The texts of files at a commit, one per path in the order asked; null where the commit holds no file there
// (server/github/files.ts fileTexts). Whatever cannot be read rejects.
export type ReadFiles = (sha: Sha, paths: readonly string[]) => Promise<(string | null)[]>;

// A reading that failed is tried again this long after.
export const EXPECTS_RETRY_MS = 60_000;

// The wait after `failures` failed readings of one job in a row: EXPECTS_RETRY_MS, doubled each time, to 8 times that
// at most, so a file GitHub never lets us read does not spend its calls once a minute for ever.
export function retryAfter(failures: number): number {
  return EXPECTS_RETRY_MS * 2 ** Math.min(Math.max(failures - 1, 0), 3);
}

// What `job` must find in main before it is leased: the ticket's expects for the first build of an approval, as the
// doctor's door starts one too; none for a rework, which builds on the ticket's own branch, or for a review.
export function asks(job: Pick<JobRow, "kind" | "cause">, ticket: Pick<TicketRow, "expects">): readonly Expect[] {
  return job.kind === "build" && job.cause === "approve" ? ticket.expects : [];
}

// The expects main at `sha` does not meet, in their order: a file that is not there, or does not hold the line. Each
// file is asked for once, however many expects name it.
export async function missingAt(read: ReadFiles, sha: Sha, expects: readonly Expect[]): Promise<Expect[]> {
  const paths = [...new Set(expects.map((x) => x.path))];
  const texts = await read(sha, paths);
  if (texts.length !== paths.length) throw new Error(`asked for ${paths.length} files at ${sha}, read ${texts.length}`);
  const at = new Map(paths.map((p, i) => [p, texts[i]!]));
  return expects.filter((x) => {
    const file = at.get(x.path)!;
    return file === null || (x.text !== null && !file.includes(x.text));
  });
}

const clean = (s: string): string => shown(s, 200, " ").text;

// What main lacked when the server put the ticket on hold (its event `phase_seq`, a `Stopped` by `server`), of what the
// ticket still expects, each path and text shown on one clean line; none once the ticket has moved on or expects none of it.
export function missingOf(db: Sql, t: Pick<TicketRow, "phase" | "phase_seq" | "expects">): Expect[] {
  if (t.phase !== "hold" || t.expects.length === 0) return [];
  const e = db.exec("SELECT kind, actor, payload FROM events WHERE seq = ? AND rejected IS NULL", [t.phase_seq])[0];
  if (e === undefined || e.kind !== "Stopped" || e.actor !== "server") return [];
  const { missing = [] } = JSON.parse(e.payload as string) as EventPayloads["Stopped"];
  return missing
    .filter((x) => t.expects.some((y) => y.path === x.path && y.text === x.text))
    .map((x) => ({ path: clean(x.path), text: x.text === null ? null : clean(x.text) }));
}

// The expects as the owner reads them: `"const A" in server/a.ts, the file b.ts`.
export function lacks(missing: readonly Expect[]): string {
  return missing.map((x) => (x.text === null ? `the file ${x.path}` : `"${x.text}" in ${x.path}`)).join(", ");
}
