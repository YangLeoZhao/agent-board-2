// In-process databases for the store's tests, and a Run (core/test/fixture.ts)
// that applies every event to a database as well as to `step`, and checks after
// each one that the two agree.
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { expect } from "vitest";
import type { NewEffect, State, StepEvent, StepResult } from "../../core/step.ts";
import type { Run } from "../../core/test/fixture.ts";
import { nodeSql, type Sql } from "../sql.ts";
import { apply, init, load, rebuild, type Env, type Incoming } from "../store.ts";

export const SCHEMA = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
export const TABLES = ["factory", "tickets", "jobs", "runners", "events", "effects", "faults", "proposals"] as const;

export const memory = (): Sql => nodeSql(new DatabaseSync(":memory:"));

// Every row of every table, as SQLite holds it.
export function dump(db: Sql, tables: readonly string[] = TABLES): string {
  return JSON.stringify(tables.map((t) => db.exec(`SELECT * FROM ${t} ORDER BY rowid`)));
}

// A new database holding the rows a state starts from: its factory row, and its runners.
export function seeded(s: State): Sql {
  const db = memory();
  init(db, SCHEMA, s.factory);
  for (const r of Object.values(s.runners)) {
    db.exec("INSERT INTO runners (id, name, token_hash, enabled, limited, can) VALUES (?, ?, ?, ?, ?, ?)", [r.id, r.name, r.token_hash, Number(r.enabled), Number(r.limited), JSON.stringify(r.can)]);
  }
  return db;
}

export const envOf = (s: State): Env => ({ config: s.config, prompts: s.prompts });

export const incoming = (e: StepEvent, dedup: string | null = null): Incoming =>
  ({ ts: e.ts, actor: e.actor, ticket_id: e.ticket_id, dedup, kind: e.kind, payload: e.payload }) as Incoming;

export function effectsAt(db: Sql, seq: number): NewEffect[] {
  return db.exec("SELECT id, ticket_id, kind, payload FROM effects WHERE created_seq = ? ORDER BY id", [seq])
    .map((r) => ({ ...r, payload: JSON.parse(r.payload as string) }) as NewEffect);
}

// expect's deep equality is slow over 100,000 events: it is only called to explain a difference.
function same<V>(actual: V, expected: V): void {
  if (!isDeepStrictEqual(actual, expected)) expect(actual).toEqual(expected);
}

export interface Backed extends Run {
  readonly db: Sql;
  readonly start: State;
  rebuilt(): void;
}

// The runs made since the list was last emptied.
export const opened: Backed[] = [];

export function backed(Base: typeof Run): new (state?: State) => Backed {
  return class extends Base implements Backed {
    readonly start: State;
    readonly db: Sql;

    constructor(state?: State) {
      super(state);
      for (const run of opened.splice(0)) run.rebuilt(); // a run ends when the next begins: few databases live at once
      this.start = this.state;
      this.db = seeded(this.state);
      opened.push(this);
    }

    override step(state: State, e: StepEvent): StepResult {
      const r = super.step(state, e);
      const env = envOf(state);
      same(apply(this.db, env, incoming(e)), { seq: e.seq, actions: r.actions, rejected: r.rejected });
      same(load(this.db, env), r.state);
      same(effectsAt(this.db, e.seq), r.effects);
      return r;
    }

    // Replaying the log from the same start gives the same bytes.
    rebuilt(): void {
      const into = seeded(this.start);
      rebuild(this.db, into, envOf(this.start));
      expect(dump(into)).toBe(dump(this.db));
    }
  };
}
