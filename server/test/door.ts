// A run with the doctor's key and an outside checker's (#406): runners 1 to 3 build and review, 4 proposes and 5
// checks from outside. Every event is applied to a database as well as to `step`, and the log is rebuilt at the end.
import type { Refusal, Then } from "../../core/door.ts";
import { WINDOW_MS } from "../../core/door.ts";
import { fixRefusal, type StepResult } from "../../core/step.ts";
import { Run, initial, sha, withDoctor } from "../../core/test/fixture.ts";
import type { EventKind, EventPayloads, ProposalId, ProposalRow, RunnerId, TicketId } from "../../core/types.ts";
import { backed } from "./harness.ts";

export const DOCTOR = 4;
export const OUTSIDE = 5;
export const YES = { addresses_failure: true, within_ask: true, weakens_nothing: true, small_enough: true, note: "" };
export const fixOf = (title = "Fix it", then: Then = "retry") => ({ title, body: "Why, what, how.", then });

export class DoorRun extends backed(Run) {
  constructor(open = true) {
    super(withDoctor(initial(3)));
    if (open) this.send("DoorSet", { open: true });
  }

  // Send at exactly this time.
  sendAt<K extends EventKind>(ts: number, kind: K, payload: EventPayloads[K]): StepResult {
    this.ts = ts - 1000;
    return this.send(kind, payload);
  }

  proposal(id: ProposalId = this.state.next.proposal - 1): ProposalRow {
    return this.state.proposals[id]!;
  }

  // Builds that fail until the work budget is spent.
  exhaust(id: TicketId, runner: RunnerId = 1): void {
    while (this.ticket(id).phase === "build") {
      this.lease(id, runner);
      const j = this.jobOf(id);
      this.send("JobReported", {
        job: j.id, token: j.token!, runner, observation: null, diff: null,
        result: { pushed: null, pr_number: null, failed_step: "model", note: null, usage: null, leak: false },
      });
    }
  }

  parked(title?: string): TicketId {
    const id = this.create(title);
    this.approve(id);
    this.exhaust(id);
    return id;
  }

  refusal(parent: TicketId, then: Then = "retry", ts = this.ts + 1000): Refusal | null {
    return fixRefusal(this.state, { parent, park: this.ticket(parent).phase_seq, then }, ts);
  }

  propose(parent: TicketId, then: Then = "retry"): ProposalId {
    const r = this.send("FixProposed", { runner: DOCTOR, parent, park: this.ticket(parent).phase_seq, ...fixOf(`Fix T${parent}`, then) });
    if (r.rejected !== null) throw new Error(`T${parent}: ${this.refusal(parent, then)}`);
    return this.proposal().id;
  }

  check(proposal: ProposalId, runner: RunnerId, over: Partial<typeof YES> = {}): StepResult {
    return this.send("FixChecked", { proposal, runner, ...YES, ...over });
  }

  step1(proposal: ProposalId): StepResult {
    return this.send("FixStep", { proposal });
  }

  // Both passes, the window over, and the machine's approval: the fix is a ticket and builds.
  approved(parent: TicketId, then: Then = "retry"): { proposal: ProposalId; fix: TicketId } {
    const proposal = this.propose(parent, then);
    this.check(proposal, 1);
    this.check(proposal, 2);
    this.sendAt(this.proposal(proposal).proposed_at + WINDOW_MS, "FixStep", { proposal });
    return { proposal, fix: this.proposal(proposal).ticket! };
  }

  // From its queued build to the merge.
  merge(id: TicketId): void {
    const n = this.seq; // each merge's commits are its own
    this.lease(id);
    this.push(id, sha(`head-${id}-${n}`));
    this.ci(id, "pass", [n]);
    this.lease(id);
    this.review(id, "approve");
    this.send("PrObserved", this.read(id));
    this.send("MergeAnswered", { ticket: id, outcome: "merged", merge_sha: sha(`merge-${id}-${n}`), observation: null });
    if (this.ticket(id).phase !== "merged") throw new Error(`T${id} is in ${this.ticket(id).phase}`);
  }

  // The parent parked, its fix merged, and the step on the parent still due.
  landed(then: Then = "retry"): { parent: TicketId; proposal: ProposalId; fix: TicketId } {
    const parent = this.parked();
    const x = this.approved(parent, then);
    this.merge(x.fix);
    return { parent, ...x };
  }
}
