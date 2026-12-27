// A row changes only inside `step`'s transaction or through a column named in UNLOGGED (#209).
// This reads the SQL the server's code writes as string literals: an UPDATE of a named table may
// set only its UNLOGGED columns, and any other write to a table of the factory (an INSERT, a
// DELETE, a REPLACE, or an UPDATE whose table or columns are built at run time) must be one of
// the sites below. It cannot see SQL assembled from pieces that do not start a literal, nor
// whether a listed site still runs where its reason says. Tests, server/test and server/sim are
// not the server.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, test } from "vitest";
import { UNLOGGED, type Table } from "./store.ts";

const TABLES: readonly Table[] = ["factory", "tickets", "jobs", "runners", "events", "effects", "faults", "proposals"];
const SERVER = new URL(".", import.meta.url).pathname;

// file: the start of the statement, as written. Each is `step`'s own write or a copy of whole rows.
const SITES: Readonly<Record<string, readonly string[]>> = {
  "store.ts": [
    "INSERT INTO ${table}", // commit: the rows `step` returned
    "UPDATE factory SET halted = 1, halt_reason = 'invariant'", // refuse: the logged InvariantViolated, replayed by rebuild
    "UPDATE ${table} SET ${cols", // applyUnlogged: UNLOGGED columns, copied
    // replayLoggedEvents (T280): an event logged before migration 18 left every head without a builder, as the migration did
    "UPDATE tickets SET built_by = NULL",
    // replayLoggedEvents (T341): an event logged before migration 20 left every merged ticket without the main it merged over, as the migration did
    "UPDATE tickets SET merged_over = NULL",
  ],
  // migration 3 (#180): the renamed column held commits, not reviews; cleared once at upgrade, before any step runs
  // migration 11 (#406): the new column takes what the log already says; set once at upgrade
  "migrations.ts": ["UPDATE tickets SET owner_reviews = NULL", "UPDATE factory SET main_red = COALESCE((SELECT ",
    // migration 13: every review job and approval there was is the seat claude's; set once at upgrade
    "UPDATE jobs SET seat = 'claude'", "UPDATE tickets SET rev_yes = ", "UPDATE tickets SET rev_open = ", "UPDATE tickets SET rev_fresh = "],
  "export.ts": ["INSERT INTO ${as}"], // insertRows: whole rows of an export, into an empty database or the import's copies
  "import.ts": [
    "DELETE FROM factory", // the empty factory's row, replaced by the export's in one transaction (#211)
    "INSERT INTO ${t} (", // the import's copies moved into the empty factory, whole rows
  ],
};
const used = new Set<string>();

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    if (d.isDirectory()) return d.name === "test" || d.name === "sim" ? [] : files(p);
    return d.name.endsWith(".ts") && !d.name.endsWith(".test.ts") ? [p] : [];
  });
}

const WRITE = /(["'`])\s*((?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|DELETE\s+FROM|UPDATE)\s+(\$\{\w+\}|\w+)(?:(?!\1)[\s\S])*)/gi; // the whole literal, across lines

// Every write in `text` that the rule does not allow.
function offenders(file: string, text: string): string[] {
  const out: string[] = [];
  for (const [, , sql, table] of text.matchAll(WRITE)) {
    const literal = !table!.startsWith("${");
    if (literal && !TABLES.includes(table as Table)) continue;
    const set = /^UPDATE\s+\w+\s+SET\s+(.*?)(?:\s+WHERE\b|$)/is.exec(sql!);
    if (literal && set !== null && !set[1]!.includes("${")) {
      const cols = [...set[1]!.matchAll(/(\w+)\s*=(?!=)/g)].map((m) => m[1]!);
      if (cols.length > 0 && cols.every((c) => UNLOGGED[table as Table]?.includes(c))) continue; // none read is not safe
    }
    const site = (SITES[file] ?? []).find((s) => sql!.startsWith(s));
    if (site !== undefined) {
      used.add(`${file}: ${site}`);
      continue;
    }
    out.push(`${file}: ${sql!.trim()}`);
  }
  return out;
}

test("no server code writes a logged column outside step", () => {
  const found = files(SERVER).flatMap((f) => offenders(relative(SERVER, f), readFileSync(f, "utf8")));
  expect(found).toEqual([]);
  expect(Object.entries(SITES).flatMap(([f, ss]) => ss.map((s) => `${f}: ${s}`)).filter((s) => !used.has(s))).toEqual([]); // no stale site
});

test("the check sees a write of a logged column, and allows only UNLOGGED ones", () => {
  expect(offenders("github/webhook.ts", 'db.exec("UPDATE tickets SET observe_due = ? WHERE id = ?", [now, id]);')).toEqual(["github/webhook.ts: UPDATE tickets SET observe_due = ? WHERE id = ?"]);
  expect(offenders("x.ts", "db.exec(`DELETE FROM jobs WHERE id = ?`)")).toHaveLength(1);
  expect(offenders("x.ts", "db.exec(`UPDATE ${t} SET a = 1`)")).toHaveLength(1);
  expect(offenders("x.ts", 'db.exec("UPDATE faults SET notified_at = ?, notify_count = notify_count + 1, issue_number = COALESCE(?, issue_number) WHERE id = ?")')).toEqual([]);
  expect(offenders("x.ts", 'db.exec("INSERT INTO schema_migrations (version) VALUES (?)")')).toEqual([]);
  expect(offenders("x.ts", "db.exec(`UPDATE jobs SET expires_at = ?,\n  state = 'leased'\n  WHERE id = ?`)")).toHaveLength(1);
  expect(offenders("x.ts", "db.exec(`UPDATE jobs\n  SET expires_at = ?\n  WHERE id = ?`)")).toEqual([]);
  expect(offenders("x.ts", 'db.exec("UPDATE jobs SET (expires_at) = (?)")')).toHaveLength(1);
});
