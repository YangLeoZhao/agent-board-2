// The observer (server/observer.ts): the scan for an unverified diff, the guard on a
// reading of main that is out, and the drop of a webhook's ask for a PR not observed.
import { describe, expect, test } from "vitest";
import type { TicketId, TicketRow, Ts } from "../core/types.ts";
import { Observer, unverifiedSince } from "./observer.ts";
import type { Sql } from "./sql.ts";
import { World } from "./test/world.ts";

describe("unverifiedSince", () => {
  test("skips a reading with no fingerprint field instead of stopping at it", () => {
    const rows = [{ ts: 3, fp: "null" }, { ts: 2, fp: null }, { ts: 1, fp: "null" }];
    const db = { iterate: () => rows } as unknown as Sql;
    expect(unverifiedSince(db, 1 as TicketId, 0)).toBe(1);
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
});
