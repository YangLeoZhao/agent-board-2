// The rehearsal's replay check (replay.ts, issue #192): from a snapshot read through the owner's
// door at the start of a run, only the run's events are decided again. History from before it,
// answered under other rules, cannot turn it red; a row changed by hand, an event missing or an
// answer that differs still does.
import { expect, test } from "vitest";
import { owner } from "../../server/owner.ts";
import { OWNER_TOKEN, ownerAuth } from "../../server/test/access.ts";
import { ENV, World } from "../../server/test/world.ts";
import type { Owner } from "./owner.ts";
import { replays, snapshotOf, type Taken } from "./replay.ts";

const door = async (w: World): Promise<Owner> => {
  const auth = await ownerAuth(async () => []);
  return {
    call: async (method: string, path: string, body?: unknown) => {
      const res = await owner(w.factory, auth, new Request(`http://factory${path}`, {
        method, headers: { authorization: `Bearer ${OWNER_TOKEN}` }, body: body === undefined ? null : JSON.stringify(body),
      }));
      return { status: res.status, body: await res.json() };
    },
  } as unknown as Owner;
};

const edit = (s: Taken, table: string, change: (rows: Record<string, unknown>[]) => Record<string, unknown>[]): Taken =>
  ({ seq: s.seq, tables: s.tables.map(([t, rows]) => [t, t === table ? change(structuredClone(rows) as Record<string, unknown>[]) : rows]) }) as Taken;

test("replays only the run's events: older answers are not decided again; a hand edit, a lost event or another answer fails it", async () => {
  const w = await new World().start();
  const t1 = await w.create();
  await w.approve(t1);
  await w.lease(t1);
  await w.push(t1);
  await w.alarm();
  const o = await door(w);
  // The history before the run, as older rules answered it: an event's logged answer no longer
  // what today's `step` gives. A replay from seq 1 would refuse it.
  w.db.exec("DROP TRIGGER events_no_update");
  w.db.exec("UPDATE events SET actions = '[\"Deliver\",\"BuildPush\",\"OtherPush\"]' WHERE kind = 'JobReported'");
  const start = await snapshotOf(o);
  expect(await snapshotOf(o, 3)).toEqual(start); // read in pages, the same

  const t2 = await w.create();
  await w.approve(t2);
  await w.lease(t2);
  await w.push(t2);
  await w.send("Stopped", { ticket: t1 });
  await w.alarm();
  const end = await snapshotOf(o);
  expect(replays(ENV, start, end)).toEqual({ events: end.seq - start.seq, tickets: 2 });

  const handEdit = edit(end, "tickets", (rows) => rows.map((r) => (r.id === t1 ? { ...r, work_used: 1 } : r)));
  expect(() => replays(ENV, start, handEdit)).toThrow(`tickets ${t1}: the replay has {"work_used":0}, the factory {"work_used":1}`);
  const lost = edit(end, "events", (rows) => rows.filter((r) => r.seq !== start.seq + 2));
  expect(() => replays(ENV, start, lost)).toThrow();
  const other = edit(end, "events", (rows) => rows.map((r) => (r.seq === end.seq ? { ...r, actions: '["Halt"]' } : r)));
  expect(() => replays(ENV, start, other)).toThrow(`event ${end.seq} was logged as`);
  expect(() => replays(ENV, end, end)).toThrow(`no event since seq ${end.seq}`);
});

test("a webhook's observe_due, written outside step, neither fails the check nor hides another difference", async () => {
  const w = await new World().start();
  const o = await door(w);
  const t = await w.create();
  await w.approve(t);
  await w.lease(t);
  await w.push(t);
  const start = await snapshotOf(o);
  await w.ciPass(t);
  w.db.exec("UPDATE tickets SET observe_due = 7 WHERE id = ?", [t]); // as server/github/webhook.ts does
  await w.lease(t);
  await w.review(t, "changes"); // keeps the deadline, so the event's ticket_after carries it
  const end = await snapshotOf(o);
  expect(replays(ENV, start, end).events).toBe(end.seq - start.seq);
  const handEdit = edit(end, "tickets", (rows) => rows.map((r) => ({ ...r, work_used: 2 })));
  expect(() => replays(ENV, start, handEdit)).toThrow(`tickets ${t}: the replay has {"work_used":1}, the factory {"work_used":2}`);
});

test("a page the query's byte cap cuts short goes on from its last row", async () => {
  const w = await new World().start();
  for (let i = 0; i < 5; i++) await w.create();
  const o = await door(w);
  const capped = {
    call: async (method: string, path: string, body?: unknown) => {
      const res = await (o as unknown as { call: (m: string, p: string, b?: unknown) => Promise<{ status: number; body: any }> }).call(method, path, body);
      const cut = String((body as { sql: string }).sql).includes("rowid_") && res.body.rows.length > 2;
      return cut ? { status: 200, body: { rows: res.body.rows.slice(0, 2), truncated: true } } : res;
    },
  } as unknown as Owner;
  expect(await snapshotOf(capped)).toEqual(await snapshotOf(o));
});
