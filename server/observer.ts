// The observer: reads due PRs and main through GitHubPort (design §3.8), and
// turns a reading into a PrObserved or MainObserved event only if `step` would
// change something with it. A reading that changes nothing is not logged, so the
// time of the next one is kept here, in memory: a restart only reads once more.
//
// A reading is complete or it is discarded: if the port's promise rejects, no
// event is produced, and the PR is read again at its next sweep.
import { sweepSeconds, type StepResult } from "../core/step.ts";
import type { FactoryRow, TicketId, TicketRow, Ts } from "../core/types.ts";
import type { Ctx } from "./effects.ts";
import { apply, load, preview, type Incoming } from "./store.ts";

// Spec `Busy`: main is read on its own only while one of these is moving.
const BUSY: ReadonlySet<string> = new Set(["build", "ci", "review", "queued", "merge", "merging"]);

// A reading changes something if `step` takes an action or requests an effect with
// it, or if it changes the factory row other than the time main was last seen.
export function changes(before: FactoryRow, r: StepResult): boolean {
  if (r.actions.length > 0 || r.effects.length > 0) return true;
  return r.rows.factory !== null && JSON.stringify({ ...r.rows.factory, main_seen_at: 0 }) !== JSON.stringify({ ...before, main_seen_at: 0 });
}

export class Observer {
  // Tickets whose last reading changed nothing, or failed: the observe_due it was for, and when to read again.
  private readonly quiet = new Map<TicketId, { readonly due: Ts; readonly until: Ts; readonly failed: boolean }>();
  private mainAt: Ts = -Infinity;
  private readonly x: Ctx;

  constructor(x: Ctx) {
    this.x = x;
  }

  // When the ticket's PR is next read. Never while a branch update or merge call is out: its answer comes first.
  dueAt(t: TicketRow): Ts | null {
    if (t.observe_due === null || t.effect_id !== null) return null;
    const q = this.quiet.get(t.id);
    return q !== undefined && q.due === t.observe_due ? q.until : t.observe_due;
  }

  // Whether the ticket's PR may be read out of turn now: not until a sweep after a reading that failed.
  mayRead(t: TicketRow, now: Ts): boolean {
    const q = this.quiet.get(t.id);
    return q === undefined || q.due !== t.observe_due || !q.failed || q.until <= now;
  }

  // When main is next read on its own, if it is.
  mainDueAt(tickets: readonly TicketRow[]): Ts | null {
    return tickets.some((t) => BUSY.has(t.phase)) ? this.mainAt : null;
  }

  async observe(now: Ts): Promise<void> {
    const tickets = Object.values(load(this.x.db, this.x.env).tickets);
    const prs = tickets.filter((t) => (this.dueAt(t) ?? Infinity) <= now).map((t) => this.readPr(t, now));
    const main = (this.mainDueAt(tickets) ?? Infinity) <= now ? [this.readMain(now)] : [];
    await Promise.all([...prs, ...main]);
  }

  // Applies the event if it changes something.
  private offer(e: Incoming): void {
    const { db, env } = this.x;
    if (changes(load(db, env).factory, preview(db, env, e))) apply(db, env, e);
  }

  // Reads the ticket's PR now. False if the reading failed.
  async readPr(t: TicketRow, now: Ts): Promise<boolean> {
    const quiet = (failed: boolean) => this.quiet.set(t.id, { due: t.observe_due!, until: now + sweepSeconds(this.x.env.config, t) * 1000, failed });
    let o;
    try {
      o = await this.x.github.observePr(t.pr_number!);
    } catch {
      quiet(true);
      return false;
    }
    this.offer({ ts: this.x.clock.now(), actor: "github", ticket_id: t.id, dedup: null, kind: "PrObserved", payload: o });
    quiet(false); // a reading that was applied gave the ticket a new observe_due, which the quiet entry does not hold back
    return true;
  }

  private async readMain(now: Ts): Promise<void> {
    this.mainAt = now + this.x.env.config.timers.sweep_active_s * 1000;
    const seen = load(this.x.db, this.x.env).factory.main_seen_at;
    const payload = await this.x.github.observeMain().catch(() => null);
    // Main read since this one began (by a PR's reading): this reading may be of an older main.
    if (payload === null || load(this.x.db, this.x.env).factory.main_seen_at !== seen) return;
    this.offer({ ts: this.x.clock.now(), actor: "github", ticket_id: null, dedup: null, kind: "MainObserved", payload });
  }
}
