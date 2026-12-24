// The doctor and the checkers as actors (#406), over the real DoorApi: the doctor proposes, the sim's own runners are the
// two required checkers, and an outside one may veto. They keep their own record of what they asked and were told, which
// check.ts holds the machine's steps to. Their draws are their own, so a seed without them runs as it did.
import { LIMIT_MS, WINDOW_MS } from "../../core/door.ts";
import type { ProposalId, RunnerId, TicketId, Ts } from "../../core/types.ts";
import type { DoorApi } from "../door-api.ts";
import { Rng } from "./rng.ts";

export interface DoorKey {
  readonly id: RunnerId;
  readonly credential: string;
  readonly required: boolean;
}

export interface Asked {
  readonly at: Ts;
  readonly parent: TicketId;
  readonly passed: Set<RunnerId>; // required checkers only
  readonly answered: Set<RunnerId>;
  vetoed: boolean;
  readonly slow: DoorKey | null; // a required checker that is down until the window has closed (the drain)
}

interface Parked {
  readonly id: TicketId;
  readonly park: number;
  readonly refused: { readonly retry: string | null; readonly supersede: string | null };
}
interface Sent {
  readonly key: DoorKey;
  readonly path: string;
  readonly body: object;
  readonly idempotency: string;
  readonly taken: boolean;
  readonly answer: string; // status and body
}

export class SimDoor {
  readonly asked = new Map<ProposalId, Asked>();
  readonly violations: string[] = []; // answers the contract does not allow; world.ts fails the step
  private readonly rng: Rng;
  private readonly doctor: DoorKey;
  private readonly checkers: readonly DoorKey[];
  private readonly now: () => Ts;
  private last: Sent | null = null;
  private n = 0;

  constructor(seed: number, doctor: DoorKey, checkers: readonly DoorKey[], now: () => Ts) {
    this.rng = new Rng(seed ^ 0x406406);
    this.doctor = doctor;
    this.checkers = checkers;
    this.now = now;
  }

  private async call(api: DoorApi, key: DoorKey, path: string, body?: object, idempotency = ""): Promise<{ status: number; body: Record<string, unknown> }> {
    const headers = { authorization: `Bearer ${key.credential}`, ...(body === undefined ? {} : { "idempotency-key": idempotency }) };
    const res = await api.handle(new Request(`http://sim${path}`, body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) }));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  private async post(api: DoorApi, key: DoorKey, path: string, body: object): Promise<{ status: number; body: Record<string, unknown> }> {
    const idempotency = `d${++this.n}`;
    const r = await this.call(api, key, path, body, idempotency);
    this.last = { key, path, body, idempotency, taken: r.status === 200, answer: JSON.stringify(r) };
    return r;
  }

  private async parked(api: DoorApi): Promise<Parked[]> {
    return (await this.call(api, this.doctor, "/doctor/parked")).body.parked as Parked[];
  }

  // The doctor may be wrong about anything it can say: only what it reads is held to what it is then answered.
  private async propose(api: DoorApi, t: Parked, then: "retry" | "supersede", park = t.park): Promise<void> {
    const at = this.now();
    const r = await this.post(api, this.doctor, "/doctor/proposals", { parent: t.id, park, title: `Fix T${t.id}`, body: "why, what, how", then });
    const told = t.refused[then];
    if (r.status === 200) {
      this.asked.set(r.body.proposal as number, { at, parent: t.id, passed: new Set(), answered: new Set(), vetoed: false, slow: this.rng.bool(0.5) ? this.rng.pick(this.checkers.filter((k) => k.required)) : null });
      if (told !== null || park !== t.park) this.violations.push(`a proposal for T${t.id} was taken: the doctor was told ${told}, and named park ${park} of ${t.park}`);
      if (Date.parse(r.body.closes_at as string) !== at + WINDOW_MS) this.violations.push(`proposal ${r.body.proposal} closes at ${r.body.closes_at}`);
    } else if (r.status !== 409 || typeof r.body.why !== "string" || (park === t.park && told === null && r.body.why !== "systemic")) { // a lease that ran out may pause a runner as it is asked
      this.violations.push(`a proposal for T${t.id}, told ${told}, was answered ${r.status} ${JSON.stringify(r.body)}`);
    }
  }

  private async answer(api: DoorApi, key: DoorKey, id: ProposalId, yes: boolean): Promise<void> {
    const x = this.asked.get(id)!;
    const late = this.now() >= x.at + (key.required ? LIMIT_MS : WINDOW_MS);
    const r = await this.post(api, key, `/checker/proposals/${id}/answer`, { addresses_failure: true, within_ask: yes, weakens_nothing: true, small_enough: true, note: "" });
    const want = x.answered.has(key.id) ? [409] : late || x.vetoed ? [410] : [200, 410]; // the park may be over, or the fix approved
    if (!want.includes(r.status)) this.violations.push(`R${key.id}'s answer to proposal ${id} was answered ${r.status}, not ${want.join(" or ")}`);
    if (r.status !== 200) return;
    x.answered.add(key.id);
    if (!yes) x.vetoed = true;
    else if (key.required) x.passed.add(key.id);
  }

  private async waiting(api: DoorApi, key: DoorKey): Promise<ProposalId[]> {
    const ids = ((await this.call(api, key, "/checker/proposals")).body.proposals as { id: ProposalId }[]).map((x) => x.id);
    for (const id of ids) if (this.asked.get(id)?.answered.has(key.id) !== false) this.violations.push(`R${key.id} was shown proposal ${id}, which it answered or no one made`);
    return ids;
  }

  // One step of chaos. True: the owner uses the door's switch now.
  async act(api: DoorApi, open: boolean): Promise<boolean> {
    const { rng } = this;
    const roll = rng.next();
    if (roll < 0.35) {
      const parked = await this.parked(api);
      const free = parked.filter((t) => t.refused.retry === null || t.refused.supersede === null);
      const t = free.length > 0 && rng.bool(0.8) ? rng.pick(free) : parked.length > 0 ? rng.pick(parked) : null;
      if (t !== null) await this.propose(api, t, t.refused.retry !== null || rng.bool(0.25) ? "supersede" : "retry", rng.bool(0.05) ? t.park - 1 : t.park);
    } else if (roll < 0.8) {
      const key = rng.pick(this.checkers);
      const ids = await this.waiting(api, key);
      const all = [...this.asked.keys()];
      if (ids.length > 0) await this.answer(api, key, rng.pick(ids), rng.bool(0.85));
      else if (all.length > 0 && rng.bool(0.3)) await this.answer(api, key, rng.pick(all), rng.bool(0.5)); // answered, or closed
    } else if (roll < 0.86 && this.last !== null && (this.last.taken || this.last.key !== this.doctor)) { // a refused proposal is decided afresh
      const { key, path, body, idempotency, answer } = this.last;
      const again = JSON.stringify(await this.call(api, key, path, body, idempotency));
      if (again !== answer) this.violations.push(`${path} sent again was answered ${again}, first ${answer}`);
    }
    return rng.bool(open ? 0.02 : 0.3);
  }

  // A draw of the door's own, for what its owner does (world.ts).
  chance(p: number): boolean {
    return this.rng.bool(p);
  }

  // The drain: everything that may be proposed is, and the checkers answer it, the outside one too, half the time one of them late; nearly all pass it.
  // False while a fault holds the door: with nothing left broken it must end, or a parked ticket waits for ever.
  async drain(api: DoorApi): Promise<boolean> {
    const parked = await this.parked(api);
    for (const t of parked) if (t.refused.retry === null) await this.propose(api, t, "retry");
    for (const key of this.checkers) {
      for (const id of await this.waiting(api, key)) {
        const x = this.asked.get(id)!;
        if (x.slow !== key || this.now() >= x.at + WINDOW_MS) await this.answer(api, key, id, this.rng.bool(0.95));
      }
    }
    return !parked.some((t) => t.refused.retry === "systemic");
  }
}
