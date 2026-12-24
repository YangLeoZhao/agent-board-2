// The owner's interface over HTTP (server/owner.ts), as the scenarios drive it: commands
// with an Idempotency-Key, and the reads they assert on. Nothing else reaches the factory.
import { randomUUID } from "node:crypto";
import type { EventKind, Phase, ProposalRow, TicketRow } from "../../core/types.ts";

export interface Ticket extends TicketRow {
  readonly waiting: { readonly on: string; readonly detail: string | null };
}
export interface Logged {
  readonly seq: number;
  readonly kind: EventKind;
  readonly actor: string;
  readonly payload: any;
  readonly actions: readonly string[];
  readonly rejected: string | null;
}

export class Owner {
  readonly url: () => string;
  readonly log: (line: string) => void;
  private readonly token: string;
  constructor(url: () => string, token: string, log: (line: string) => void = () => {}) {
    this.url = url;
    this.token = token;
    this.log = log;
  }

  async call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await fetch(`${this.url()}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${this.token}`,
            ...(method === "GET" ? {} : { "idempotency-key": randomUUID() }),
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(30_000),
        });
        const text = await res.text();
        return { status: res.status, body: text === "" ? null : JSON.parse(text) };
      } catch (e) {
        if (attempt >= 5) throw e; // the server restarting: a read is asked again
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
  }

  private async ok(method: string, path: string, body?: unknown): Promise<any> {
    const r = await this.call(method, path, body);
    if (r.status !== 200) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  }

  async create(title: string, body: string): Promise<number> {
    const id = (await this.ok("POST", "/tickets", { title, body })).ticket as number;
    this.log(`owner: created T${id}`);
    return id;
  }
  async approve(id: number): Promise<void> {
    await this.ok("POST", `/tickets/${id}/approve`, { spec_hash: (await this.ticket(id)).spec_hash });
    this.log(`owner: approved T${id}`);
  }
  async stop(id: number): Promise<{ status: number; body: any }> {
    return this.call("POST", `/tickets/${id}/stop`, {});
  }
  async edit(id: number, title: string, body: string): Promise<void> {
    await this.ok("PUT", `/tickets/${id}`, { version: (await this.ticket(id)).version, title, body });
  }
  async halt(note: string): Promise<void> {
    await this.ok("POST", "/factory/halt", { note });
  }
  async resume(): Promise<void> {
    await this.ok("POST", "/factory/resume", {});
  }
  async runnerAdd(name: string, tokenHash: string, can?: readonly string[]): Promise<number> {
    return (await this.ok("POST", "/runners", { name, token_hash: tokenHash, ...(can === undefined ? {} : { can }) })).runner as number;
  }

  async ticket(id: number): Promise<Ticket> {
    return (await this.ok("GET", `/tickets/${id}`)).ticket as Ticket;
  }
  async events(id: number): Promise<Logged[]> {
    return (await this.ok("GET", `/tickets/${id}`)).events as Logged[];
  }
  async faults(): Promise<any[]> {
    return (await this.ok("GET", "/faults")).faults;
  }
  async factory(): Promise<any> {
    return (await this.ok("GET", "/factory")).factory;
  }
  // The doctor's door (#406): the owner's switch, and every proposal, the latest first.
  async door(open: boolean): Promise<void> {
    await this.ok("POST", "/factory/door", { open });
  }
  async proposals(): Promise<ProposalRow[]> {
    return (await this.ok("GET", "/proposals")).proposals as ProposalRow[];
  }
  async runners(): Promise<{ id: number; name: string; enabled: boolean; last_seen_at: number | null }[]> {
    return (await this.ok("GET", "/factory")).runners;
  }
  async info(): Promise<{ readonly repo: string | null; readonly commit: string | null }> {
    const b = await this.ok("GET", "/factory");
    return {
      repo: typeof b?.repo === "string" ? b.repo : null,
      commit: typeof b?.commit === "string" ? b.commit : null,
    };
  }
  async commit(): Promise<string | null> {
    return (await this.info()).commit;
  }
  async allEvents(): Promise<Logged[]> {
    const out: Logged[] = [];
    for (;;) {
      const page = (await this.ok("GET", `/events?after=${out.at(-1)?.seq ?? 0}`)).events as Logged[];
      if (page.length === 0) return out;
      out.push(...page);
    }
  }

  // Polls the ticket until `done` holds. A run on Leo's account can stop on its usage limit:
  // that is the limited state working, so the wait is long, not a failure. A ticket waiting on the
  // owner (parked, held, in `owner`, or the factory halted) cannot get there unless the owner acts,
  // so the wait ends at once, unless `ownerActs`: the scenario is the owner about to act (#207). A parked
  // ticket ends it even then: no scenario's action unparks one while it waits. Nor does anything move a
  // merged ticket (spec MergedStays) or an archived one: either ends it at once too (#237).
  async until(id: number, what: string, done: (t: Ticket) => boolean, timeoutMs: number, ownerActs = false): Promise<Ticket> {
    const end = Date.now() + timeoutMs;
    let last: Ticket | null = null;
    const where = (t: Ticket | null) =>
      `phase ${t?.phase}${t?.park_reason ? ` (parked: ${t.park_reason})` : ""}, waiting on ${t?.waiting.on} ${t?.waiting.detail ?? ""}`;
    while (Date.now() < end) {
      last = await this.ticket(id);
      if (done(last)) return last;
      if (last.phase === "merged" || last.archived) throw new Error(`T${id}: not ${what}, and nothing moves it now: ${where(last)}${last.archived ? " (archived)" : ""}`);
      if (last.phase === "parked" || (!ownerActs && last.waiting.on.startsWith("owner:"))) throw new Error(`T${id}: not ${what}, and only the owner can move it: ${where(last)}`);
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`T${id}: not ${what} after ${timeoutMs} ms: ${where(last)}`);
  }
  phase(id: number, phase: Phase, timeoutMs: number, ownerActs = false): Promise<Ticket> {
    return this.until(id, phase, (t) => t.phase === phase, timeoutMs, ownerActs);
  }
}
