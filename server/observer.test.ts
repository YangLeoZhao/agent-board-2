// The observer (server/observer.ts): the scan for an unverified diff, the guard on a
// reading of main that is out, and the drop of a webhook's ask for a PR not observed.
import { describe, expect, test } from "vitest";
import { initial } from "../core/test/fixture.ts";
import type { TicketId, TicketRow, Ts } from "../core/types.ts";
import { Observer, unverifiedSince } from "./observer.ts";
import type { Sql } from "./sql.ts";
import { init } from "./store.ts";
import { SCHEMA, memory } from "./test/harness.ts";
import { World } from "./test/world.ts";

describe("unverifiedSince", () => {
  test("skips a reading with no fingerprint field instead of stopping at it", () => {
    const rows = [{ ts: 3, fp: "null" }, { ts: 2, fp: null }, { ts: 1, fp: "null" }];
    const db = { iterate: () => rows } as unknown as Sql;
    expect(unverifiedSince(db, 1 as TicketId, 0)).toBe(1);
  });

  test("counts only accepted readings", () => {
    const db = memory();
    init(db, SCHEMA, initial().factory);
    const observed = (seq: number, fp: string | null, rejected: string | null) =>
      db.exec(
        `INSERT INTO events (seq, ts, kind, actor, ticket_id, payload, actions, rejected, config_hash)
         VALUES (?, ?, 'PrObserved', 'github', 7, ?, '[]', ?, 'c')`,
        [seq, seq * 1000, JSON.stringify({ diff_fp: fp }), rejected],
      );
    observed(1, null, null);
    observed(2, "f", "invalid"); // a refused verified reading does not end the period
    observed(3, null, null);
    expect(unverifiedSince(db, 7, 0)).toBe(1000);
    observed(4, "f", null);
    observed(5, null, "invalid"); // nor does a refused unverified reading start one
    expect(unverifiedSince(db, 7, 0)).toBeNull();
  });
});

describe("Observer", () => {
  test("mainMoved does not reset a reading of main that is out", async () => {
    const w = await new World().start();
    const id = await w.create();
    await w.approve(id);
    expect(w.ticket(id).phase).toBe("build");
    const o = new Observer(w.factory.x);
    let p: Promise<unknown> | undefined;
    o.start(w.clock.now(), (f) => {
      p = f();
    });
    expect(p).toBeDefined();
    expect(o.mainDueAt()).toBe(Infinity);
    o.mainMoved();
    expect(o.mainDueAt()).toBe(Infinity);
    await p;
  });

  test("start drops a webhook's ask for a PR that is not observed", async () => {
    const w = await new World().start();
    const o = new Observer(w.factory.x);
    o.readNow([99 as TicketId], 5 as Ts);
    o.start(10 as Ts, () => {});
    expect(o.dueAt({ id: 99, observe_due: 1000, effect_id: null } as TicketRow)).toBe(1000);
  });

  test("a CI run recorded on the ticket's row counts as started for an observer that has read nothing (a restart)", async () => {
    const w = await new World().start();
    const id = await w.create();
    await w.approve(id);
    await w.lease(id);
    await w.push(id);
    const o = new Observer(w.factory.x);
    const t = w.ticket(id);
    expect(o.ciStarted({ ...t, ci_seen: null })).toBe(false);
    expect(o.ciStarted({ ...t, ci_seen: [7] })).toBe(true);
  });
});
