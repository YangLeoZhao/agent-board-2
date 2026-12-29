// The reviewer outside (T322), the key of the seat `instinct` over the real DoorApi: it asks for the reviews that wait
// for it at /checker/reviews and answers them, as it should and as it should not: late, twice, about an old head, about
// a review that was called off, with a finding on a file the change does not touch, and now and then not at all for two
// hours. It keeps its own record of what it was shown and answered, which the server's answers are held to. Its draws
// are its own, so a seed without it runs as it did.
import type { JobId, RunnerId, Sha, Ts } from "../../core/types.ts";
import type { DoorApi } from "../door-api.ts";
import { Rng } from "./rng.ts";
import type { Act } from "./stories.ts";

export interface ReviewerKey {
  readonly id: RunnerId;
  readonly credential: string;
}

interface Shown {
  readonly head: Sha;
  readonly pr: number;
}
interface Listed {
  readonly job: JobId;
  readonly head: Sha;
  readonly pr: number;
}
interface Sent {
  readonly path: string;
  readonly body: object;
  readonly idempotency: string;
  readonly answer: string; // status and body
  readonly played: Played;
}
interface Finding {
  readonly path: string;
  readonly line: number | null;
  readonly text: string;
}
// An answer it sent, whatever it was told.
export interface Played {
  readonly job: JobId;
  readonly head: Sha;
  readonly verdict: "approve" | "changes";
  readonly findings: readonly Finding[];
}

const QUIET_MS = 2 * 3_600_000;
const ON_DIFF: Finding = { path: "src/a.ts", line: 2, text: "this line wants another look" }; // every sim diff changes it
const OFF_DIFF: Finding = { path: "docs/elsewhere.md", line: null, text: "a file this change does not touch" };

export class SimReviewer {
  readonly violations: string[] = []; // answers the contract does not allow; world.ts fails the step
  readonly counts = { approve: 0, changes: 0, gone: 0, refused: 0, again: 0 };
  private readonly rng: Rng;
  private readonly key: ReviewerKey;
  private readonly now: () => Ts;
  private readonly approved: (job: JobId, head: Sha) => void;
  private readonly shown = new Map<JobId, Shown>(); // shown, and not answered
  private readonly answered = new Map<JobId, Sha>(); // answers taken, with their head
  private readonly heads = new Set<Sha>(); // every head it was shown
  private last: Sent | null = null; // the last answer taken
  private quietUntil: Ts = 0;
  private n = 0;

  constructor(seed: number, key: ReviewerKey, now: () => Ts, approved: (job: JobId, head: Sha) => void) {
    this.rng = new Rng(seed ^ 0x240240);
    this.key = key;
    this.now = now;
    this.approved = approved;
  }

  private async call(api: DoorApi, path: string, body?: object, idempotency = ""): Promise<{ status: number; body: Record<string, unknown> }> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.key.credential}` };
    if (body !== undefined) Object.assign(headers, { "idempotency-key": idempotency, "content-type": "application/json" });
    const res = await api.handle(new Request(`http://sim${path}`, body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) }));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  // What waits for its answer now. It is never shown what it answered.
  private async list(api: DoorApi): Promise<Listed[]> {
    const r = await this.call(api, "/checker/reviews");
    if (r.status !== 200) {
      this.violations.push(`/checker/reviews was answered ${r.status} ${JSON.stringify(r.body)}`);
      return [];
    }
    const listed = (r.body.reviews as { job: JobId; head: Sha; pr: number }[]).map(({ job, head, pr }) => ({ job, head, pr }));
    for (const l of listed) {
      if (this.answered.has(l.job)) this.violations.push(`the reviewer was shown review J${l.job}, which it answered`);
      this.shown.set(l.job, { head: l.head, pr: l.pr });
      this.heads.add(l.head);
    }
    return listed;
  }

  // One answer to `job`, and what the contract allows it to be told.
  private async answer(api: DoorApi, job: JobId, head: Sha, verdict: "approve" | "changes", findings: readonly Finding[], want: readonly number[]): Promise<Played> {
    const path = `/checker/reviews/${job}/answer`;
    const body = { head, verdict, findings };
    const idempotency = `o${++this.n}`;
    const r = await this.call(api, path, body, idempotency);
    if (!want.includes(r.status)) {
      this.violations.push(`the reviewer's ${verdict} of J${job} at ${head.slice(0, 7)} with ${findings.length} finding(s) was answered ${r.status} ${JSON.stringify(r.body)}, not ${want.join(" or ")}`);
    }
    if (r.status === 410) this.counts.gone++;
    else if (r.status === 400) this.counts.refused++;
    if (r.status === 410 && this.shown.get(job)?.head === head) this.shown.delete(job); // called off or moved: never again
    const played = { job, head, verdict, findings };
    if (r.status !== 200) return played;
    this.last = { path, body, idempotency, answer: JSON.stringify(r), played };
    this.answered.set(job, head);
    this.shown.delete(job);
    this.counts[verdict]++;
    if (verdict === "approve") this.approved(job, head);
    return played;
  }

  // An answer as it should be, to a review it is shown now: the review may have moved since, and a finding needs the diff read.
  private good(api: DoorApi, l: Listed, approve: boolean): Promise<Played> {
    const findings = approve ? (this.rng.bool(0.2) ? [ON_DIFF] : []) : [ON_DIFF];
    return this.answer(api, l.job, l.head, approve ? "approve" : "changes", findings, findings.length > 0 ? [200, 410, 503] : [200, 410]);
  }

  // Whom somebody pushes to, before the reviewer answers: a pull request of a review it was shown.
  shownPr(): number | null {
    const prs = [...new Set([...this.shown.values()].map((s) => s.pr))];
    return prs.length > 0 && this.rng.bool(0.3) ? this.rng.pick(prs) : null;
  }

  // One step of chaos.
  async act(api: DoorApi): Promise<void> {
    const { rng } = this;
    if (this.now() < this.quietUntil) return;
    if (rng.bool(0.015)) {
      this.quietUntil = this.now() + QUIET_MS;
      return;
    }
    const listed = await this.list(api);
    const now = new Set(listed.map((l) => l.job));
    const roll = rng.next();
    if (roll < 0.2) {
      if (listed.length > 0) await this.good(api, rng.pick(listed), rng.bool(0.5));
    } else if (roll < 0.3) {
      // Late: a review it was shown, and has not answered, which may be called off or moved by now.
      const old = [...this.shown.entries()].filter(([j]) => !now.has(j));
      if (old.length > 0) {
        const [job, s] = rng.pick(old);
        await this.answer(api, job, s.head, "approve", [], [410]);
      } else if (listed.length > 0) {
        await this.good(api, rng.pick(listed), true);
      }
    } else if (roll < 0.45) {
      // About an old head: one it was shown for another review.
      const l = listed.length > 0 ? rng.pick(listed) : null;
      const other = l === null ? [] : [...this.heads].filter((h) => h !== l.head);
      if (l !== null && other.length > 0) await this.answer(api, l.job, rng.pick(other), "approve", [], [410]);
    } else if (roll < 0.65) {
      // A finding on a file the change does not touch.
      if (listed.length > 0) {
        const l = rng.pick(listed);
        await this.answer(api, l.job, l.head, rng.bool(0.5) ? "approve" : "changes", [OFF_DIFF], [400, 410, 503]);
      }
    } else if (roll < 0.75) {
      // Twice by the same key: an answer taken is sent again, the same request or another one.
      if (this.last !== null && rng.bool(0.5)) {
        const { path, body, idempotency, answer } = this.last;
        const again = JSON.stringify(await this.call(api, path, body, idempotency));
        if (again !== answer) this.violations.push(`${path} sent again was answered ${again}, first ${answer}`);
        this.counts.again++;
      } else if (this.answered.size > 0) {
        const [job, head] = rng.pick([...this.answered.entries()]);
        await this.answer(api, job, head, rng.bool(0.5) ? "approve" : "changes", [ON_DIFF], [409]);
        this.counts.again++;
      }
    }
  }

  // One act of a story (stories.ts), on the first review it is shown, and the one answer allowed for it: an approval or a
  // request for changes taken, a finding off the diff refused, an answer about another head it was shown gone, and its
  // last request sent again answered as before. It draws nothing. Null if there was nothing to act on.
  async play(api: DoorApi, act: Act): Promise<Played | null> {
    if (act === "again") {
      if (this.last === null) return null;
      const { path, body, idempotency, answer } = this.last;
      const again = JSON.stringify(await this.call(api, path, body, idempotency));
      if (again !== answer) this.violations.push(`${path} sent again was answered ${again}, first ${answer}`);
      this.counts.again++;
      return this.last.played;
    }
    const l = (await this.list(api))[0];
    if (l === undefined) return null;
    if (act === "approve") return this.answer(api, l.job, l.head, "approve", [], [200]);
    if (act === "changes") return this.answer(api, l.job, l.head, "changes", [ON_DIFF], [200]);
    if (act === "refused") return this.answer(api, l.job, l.head, "changes", [OFF_DIFF], [400]);
    const other = [...this.heads].find((h) => h !== l.head);
    return other === undefined ? null : this.answer(api, l.job, other, "approve", [], [410]);
  }

  // A draw of the reviewer's own, for what its owner does (world.ts).
  chance(p: number): boolean {
    return this.rng.bool(p);
  }

  // The drain: it answers all that waits, and approves it, so that every run settles.
  async drain(api: DoorApi): Promise<void> {
    for (const l of await this.list(api)) await this.answer(api, l.job, l.head, "approve", [], [200, 410]);
  }
}
