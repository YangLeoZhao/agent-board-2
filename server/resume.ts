// The factory's own resume (core/halt.ts Go): a halt because main is red ends once the factory has read main green on
// the newest commit it has seen. Called only in the turn of a reading of main itself (observer.ts readMain, effects.ts
// ProbeMain), never of a pull request's, which may name an older main than the factory knows. Its key, the halt's
// `resume:<halt_seq>`, ends each such halt once. A reading lost to a restart before this ran is made up by the next one.
import { Go, haltOf } from "../core/halt.ts";
import type { Ctx } from "./effects.ts";
import { applyIf, factoryRow } from "./store.ts";

export function mainRead(x: Ctx): void {
  const f = factoryRow(x.db);
  if (Go(haltOf(f)) === null) return;
  applyIf(x.db, x.env, {
    ts: x.clock.now(), actor: "timer", ticket_id: null, dedup: `resume:${f.halt_seq}`, kind: "Resumed", payload: { main: f.main_sha! },
  }, (r) => r.rejected === null);
}
