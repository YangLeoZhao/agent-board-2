# The doctor's door: model-checking results

**Two versions.** This first part is the one-step door (`Doctor.tla`); the current design is in "Version 2" below.

**Result.** The rules as first written break one of their own invariants and allow one harmful act. With two changes to the door every invariant and temporal property holds, and every negative control fails as it should.

Based on `origin/main` e662ac0. The bounds: 5 ticket ids for safety, 4 for liveness, `Cap` 2 unless a config says otherwise. A pass is exhaustive within those bounds, not a proof for every size.

## The two rules that had to change

1. **The door refuses while the parent has any unfinished fix** (`Blocks`). As written, "one fix per park" allows two live fixes: p parks, fix c1 starts, the owner approves p again, p parks again, fix c2 starts while c1 still runs (`Doctor.literal-twolive`, a 7-state trace). "Unfinished" must include a *parked* fix: blocking only on a working one fails too, because the owner can approve the parked fix again (`Doctor.blockworking`). The cost: a parked fix blocks further healing of its parent until the owner archives it or it merges.
2. **A fix acts only on the park it was created for** (`Pinned`). As written, "if p is still parked" is true of a later park too: the owner approves p again, p parks for another reason, then the old fix merges and retries it (or archives it) (`Doctor.literal-stale`). So the parent's `fixed` flag must hold the fix's id, or the fix must record which park it answers.

`Doctor.literal` checks the rules without these two: the other five requested invariants still pass.

## Invariants, in plain words (`Doctor.cfg`: all pass)

| Name | Meaning |
|---|---|
| NoFixOfFix | a doctor's ticket always fixes an owner's ticket, never another doctor's |
| CapHolds | at most `Cap` doctor tickets (per day, when days are modelled) |
| OneFixPerPark | one fix per park, and never two running fixes for one ticket |
| MachineRetryOnce | at most one machine retry between two owner approvals of a ticket |
| WorkIsApproved | running work was approved by the owner, or by the door, which may approve only two things: (i) the first build of a ticket it created for an owner's ticket; (ii) one retry of an owner's ticket that has a merged fix asking for "retry" |
| BoundedMachineWork | machine builds (fixes plus retries) are at most `2 * Cap` |
| NoStaleAct (added) | no fix acts on a park it was not created for |
| PerApproval (added) | whatever the cap: at most 3 machine builds (2 fixes, 1 retry) per owner approval of a ticket |
| FailedFixStops (added) | while a fix is parked, the door is shut for it and for its parent |
| NoSilentLoss (added) | every parked or superseded ticket is being healed, or is in one of the four "tell a person" states in (b). This classifies states; it does not model sending the alert |

Temporal, each under "or the owner acts for ever":

- **MachineStops**: machine steps end. Needs **no fairness**.
- **Quiesces**: eventually no machine action is enabled. Needs weak fairness on the machine's own steps only (`Doctor.nomachine` shows it is needed). In reality a doctor that declines leaves the door open; that is harmless.
- **Rests**: eventually nothing is running either. Also needs builds to end (`Doctor.nosettle`).

## TLC output

Depth is `-` where TLC printed none. For a violation the counts vary from run to run; TLC stops at the first one.

| config | expected (and got) | TLC: states, distinct | depth | time |
|---|---|---|---|---|
| Doctor | pass | 123876 generated, 24256 distinct, queue empty | 22 | 01s |
| Doctor.blockworking | violates OneFixPerPark | 127811 generated, 44863 distinct, 28509 left on queue | 9 | 01s |
| Doctor.days-work | violates BoundedMachineWork | 1053163 generated, 273044 distinct, 139478 left on queue | 12 | 03s |
| Doctor.days | pass | 4263504 generated, 872943 distinct, queue empty | 38 | 01min |
| Doctor.literal-stale | violates NoStaleAct | 39456 generated, 15557 distinct, 10624 left on queue | 8 | 00s |
| Doctor.literal-twolive | violates OneFixPerPark | 15830 generated, 6958 distinct, 5035 left on queue | 8 | 00s |
| Doctor.literal | pass | 183303 generated, 35896 distinct, queue empty | 24 | 02s |
| Doctor.live | pass | 578985 generated, 141445 distinct, queue empty | 19 | 09s |
| Doctor.nocap-work | violates BoundedMachineWork | 53046 generated, 20017 distinct, 13365 left on queue | 9 | 00s |
| Doctor.nocap | violates CapHolds | 382194 generated, 120370 distinct, 70222 left on queue | 11 | 02s |
| Doctor.nofair | pass | 578985 generated, 141445 distinct, queue empty | 19 | 04s |
| Doctor.nofixed | violates OneFixPerPark | 10366 generated, 4687 distinct, 3410 left on queue | 7 | 00s |
| Doctor.nomachine | violates-temporal Quiesces | 578985 generated, 141445 distinct, queue empty | - | 03s |
| Doctor.noorigin-work | violates WorkIsApproved | 4009 generated, 2044 distinct, 1572 left on queue | 7 | 00s |
| Doctor.noorigin | violates NoFixOfFix | 2933 generated, 1516 distinct, 1160 left on queue | 6 | 00s |
| Doctor.norecord-days | violates-temporal MachineStops | 7281346 generated, 1491345 distinct, queue empty | - | 38s |
| Doctor.norecord | violates MachineRetryOnce | 279391 generated, 89847 distinct, 53344 left on queue | 11 | 01s |
| Doctor.nosettle | violates-temporal Rests | 578985 generated, 141445 distinct, queue empty | - | 04s |
| Doctor.reach-replaced | violates NeverReplaced | 3349 generated, 1685 distinct, 1279 left on queue | 7 | 00s |
| Doctor.reach-spent | violates NeverRetrySpent | 293343 generated, 94951 distinct, 56655 left on queue | 10 | 01s |
| Doctor.reach-three | violates NeverThree | 33200 generated, 13077 distinct, 8895 left on queue | 8 | 01s |
| DoctorSteps.all7 | violates AllBound | 603 generated, 488 distinct, 186 left on queue | 10 | 00s |
| DoctorSteps | pass | 1047 generated, 696 distinct, queue empty | 10 | 00s |
| DoctorSteps.mach3 | violates MachBound | 494 generated, 382 distinct, 133 left on queue | 10 | 00s |
| TicketDoctor | pass | 49797058 generated, 7678644 distinct, queue empty | 31 | 03min |
| TicketDoctor.launder | pass | 59412424 generated, 9075720 distinct, queue empty | 31 | 04min |
| TicketDoctor.unguarded | violates WorkNeedsApproval | 2280 generated, 1070 distinct, 844 left on queue | 6 | 00s |

Requested negative controls: `noorigin`, `nofixed`, `norecord`, `nocap`. All are violated as expected. The other controls and `reach-*` configs show that further rules matter and that the interesting states are reachable.

## Answers

**(a) Can a fix that keeps parking cause more work without the owner?** No. A parked fix gets no fix of its own and no retry, and its parent stays parked with the door shut (`FailedFixStops`). It costs one ticket build, with that build's usual rework budget inside `Ticket.tla`.

**(b) Can the parent's intent be lost without an alert?** Under the rules as written, yes: a stale "supersede" can archive a ticket the owner has since approved again. With change 2, not by the door, provided a person is told in each of these states:

| State | When | Tell |
|---|---|---|
| Unfixed | a ticket is parked and no fix was made for this park: every parked doctor ticket, cap reached, older fix unfinished, or doctor declined | at once, or after a time limit if the doctor may still answer |
| FixFailed | the parent is parked and its fix parked or was archived | when the fix parks |
| RetrySpent | the fix merged and asked for a retry, but the machine retry was already used: the parent stays parked with nothing due | when the fix merges |
| Replaced | the parent was superseded | when it happens |

RetrySpent is easy to miss: everything looks green, and nothing will move (`Doctor.reach-spent`). Replaced matters most: a merged fix proves only that the fix passed review and CI, **not** that it covers what the parent asked for. No rule here checks that, so the notice should name both tickets, and undoing it should be one step. The model does not include an undo.

**(c) Longest sequence with no owner step, from one owner action?** Creating one ticket: **4 machine steps** (fix, retry, fix, final step), interleaved with 4 park or merge events, 8 in all, and 3 machine builds. `DoctorSteps` checks this exactly, with `Cap` 4 so that the cap is not what stops it. Other tickets already in flight add their own steps.

## Ambiguous or surprising points

- **The daily cap bounds tickets, not builds.** Yesterday's fixes can merge today, so builds in one day can exceed `2 * Cap` (`Doctor.days-work`: 3 builds with `Cap` 1). `2 * Cap` holds only for a cap that never resets. For a daily limit on builds, count retries too.
- **The retry record is what stops the loop, not the cap.** Without it, a ticket can retry, park, be fixed and retry for ever, a few times each day (`Doctor.norecord-days`). With it, the system stops even when the cap resets daily (`Doctor.days`; there, finished ids are reused so that running out of ids is not the reason).
- **When the retry is spent.** I left the door open to a second "retry" fix, since the fix may still be useful; its merge changes nothing on the parent. Refusing it at the door, or allowing only "supersede", would be stricter.
- **Who clears the retry record.** Only an owner approval of that ticket. Approving its fix does not.
- **"Archived" is split** into `archived` (owner) and `superseded` (machine), so the model can tell who did it. `landed` means "merged, step on the parent still due": the final step must survive a crash and run once.
- **`fixed` and the retry guard are one variable each** (`fixes`, `retries`); the controls switch off the guard that reads them. Dropping the record and dropping the check are the same here.

## What `spec/Ticket.tla` would need

Checked on a derived copy, `TicketDoctor.tla` (made by `ticket.py`), with the bounds of `Ticket.cfg` except one owner approval instead of two.

1. **"Created already approved" fits, but is not a state it allows today.** `Init` has only an unapproved idle ticket. Either add a second initial state (`phase = "build"`, job running, approved, spec current), or treat creation and `Approve` as two spec steps in one transaction, which needs no new state. The first was checked: every existing invariant and property passes.
2. **The machine retry must be a new action, not a call to `Approve`.** `Edit` and `Stop` on a parked ticket leave it parked but withdraw the approval. `Approve` sets both flags again, so a machine calling it would approve text the owner never approved, or restart a ticket the owner stopped. `WorkNeedsApproval` **does not catch this**: `TicketDoctor.launder` passes.
   - The new `MachineRetry` must require `Current` (approved and not edited) and leave those flags alone. Without the guard, TLC finds a 5-state violation (`TicketDoctor.unguarded`); with it, everything passes.
   - It must not count as an owner approval (`nApprove`), but does reset the budgets and the review, as `Approve` does.
3. **Halt.** I required "not halted" for the machine retry, and recommend the same for `DoctorFix` and "supersede". `Doctor.tla` has no halt.
4. **Not every park may be healed.** `Ticket.tla` parks for a leaked token (`BuildLeak`, `ReviewLeak`), a refused workflow change and a closed PR, all as plain `parked`. The leaks at least should always go to a person, so the park reason must reach the door. Not modelled.
5. **Comments and meaning.** "A human approved" (`approved`) and "nothing runs without a current approval" would now include the door's approval. An edited or stopped doctor ticket should need the owner, as today.
6. `Ticket.tla` has no archive; the code's `TicketArchived` event has. "Supersede" would be a machine use of it.

Not covered at all: whether the doctor's text is safe or sensible, and changes to guardrail paths. The door bounds how much work happens, not what it says.

## Files and how to run

`Doctor.tla`, `DoctorSteps.tla`, `TicketDoctor.tla`, their `.cfg` files (from `gen.py` and `ticket.py`), and `logs/` with TLC's full output. Run `./run.sh <absolute path to tla2tools.jar> [config.cfg ...]`; it uses the options of `scripts/tlc.sh`. The jar went away with the worktree; `scripts/fetch-tlc.sh` gets it again.

---

# Version 2: propose, check, approve (`Doctor2.tla`)

**Result.** Every invariant and temporal property passes, and every negative control fails as expected. The two corrections above are kept. The rules needed the decisions listed next; the machine's approval needs its own action in `Ticket.tla`.

The bounds: `K` = 2 checkers, breaker at 2. Safety: 4 ids with `Cap` 3 (enough to trip the breaker with cap to spare) and 5 ids with `Cap` 2. Temporal: 3 ids.

## What had to be decided

**When something systemic starts (rule 3):**

| In flight | Decision |
|---|---|
| a proposal | it waits, and keeps its passes. Checkers may still answer |
| a proposal with all passes | not approved until the fault clears; dropped if its park ended meanwhile |
| a fix being built | it finishes, as work in flight does under `Halt` today |
| a merged fix whose step on the parent is due (retry or supersede) | **delayed, not lost**: it runs once the fault clears. If the owner acted on the parent meanwhile, it does nothing |

- **The delayed step must be triggered by the fault clearing.** If the fault comes and goes, a machine that only looks now and then can miss every gap (`Doctor2.weak` fails; the passing configs need strong fairness on the machine).
- **Stop the checkers' time limit during a fault**, or the fault itself will veto proposals. The model allows those vetoes, so this is about usefulness, not safety.

**When the door closes (rule 4), by the breaker or the owner:**

- **Proposals are dropped**, not kept, so nothing approved by checkers long ago starts at `Reopen`. A `Reopen` that comes before the drop saves the proposal.
- **The machine retry stops too.** Rule 4 named only `Propose` and `ApproveFix`, but a retry is machine-started work, so `BreakerHolds` needs it. The step waits for `Reopen`.
- **Running work may finish**: any fix or retry already being built, through review, CI and merge. Its merge starts nothing.
- **What counts towards the breaker:** the first park of each fix the door approved. If the owner approves that fix again, a second park is not counted. A merge resets the count but never opens a closed door; `Reopen` also resets it.
- Parks during a systemic fault count too. That closes the door sooner than needed, which is the safe side; not counting them is a reasonable alternative.

**Others:**

- **An owner edit or stop of the parked parent ends that park**, as approve and archive do. The door then stays shut until the owner approves the parent again. The machine retry never renews the owner's approval.
- **An owner edit of the proposal itself voids it**: the checkers read other words.
- **A vetoed proposal uses up its park and one unit of the cap.**
- **The cap is per day, not a sliding window.** The reset may come at any moment, which allows every order of proposals a window allows, so the other results carry over. `CapHolds` itself was checked for days only: up to `2 * Cap` proposals can fall close together around a reset.
- **Not modelled: the owner approving a proposal directly.** `Ticket.tla` would allow it, since a proposal is an idle ticket. Either refuse it or read `NoApprovalWithoutChecks` as "unless the owner approved it".

## Invariants

| Name | Meaning now |
|---|---|
| NoFixOfFix, CapHolds, MachineRetryOnce, NoStaleAct | as before; the cap counts proposals, and NoStaleAct also covers approving a proposal for a park that is over |
| OneFixPerPark | one proposal per park, and never two proposed or running fixes for one ticket |
| WorkIsApproved | the ticket's text is current, and it was approved by the owner; or by the door, after all K passes, for the right park, with the door open and nothing systemic; or as the single machine retry |
| BoundedMachineWork, PerApproval | as before: `2 * Cap` builds if the cap never resets; 2 fixes and 1 retry per owner approval |
| FailedFixStops | a parked or vetoed fix keeps the door shut for its parent |
| NoApprovalWithoutChecks | no doctor ticket works without K passes |
| BreakerHolds, ClosedMeansClosed, SystemicHolds | no proposal, approval, retry or supersede happens while the breaker, the owner or a systemic fault forbids it |
| BreakerTrips | reaching the limit closes the door in the same step |
| NoSilentLoss | every parked or superseded ticket is moving, or in a state below |

**Tell a person when:** the four earlier states (Unfixed, FixFailed, RetrySpent, Replaced); **Vetoed** (the proposal was dropped and the park gets no other); **Held** (a proposal or a merged fix is waiting on a systemic fault or a closed door); and once, for the whole factory, **the breaker closed the door**. As before this classifies states; sending the alert is not modelled.

**CheckersOnlyVeto** passes: a checker's step changes only its own answer. That checkers can only reduce work follows from the definitions: passes are read in one place, as an extra condition on `ApproveFix`, and a fail is read only there and in `Drop`, which starts nothing. "K passes" must mean K *different* checkers; the model counts each once, and the code must enforce it.

**Temporal** (each "or the owner acts for ever"): **MachineStops**, machine and checker steps end with no fairness, also when the cap resets daily. **Quiesces**, eventually nothing is enabled, given strong fairness on the machine and a time limit on checkers (`Doctor2.notimeout` fails without it). **Rests**, eventually nothing runs, and nothing waits except on a fault or a closed door.

## Longest sequence after one owner action

Creating one ticket: **10 steps by the machine and its checkers**: 6 machine steps (propose, approve, final step, twice) and 4 checker answers. With 4 park or merge events, 14 in all. Still 3 machine builds. For K checkers: `6 + 2K`; only K = 2 was checked. Pauses for systemic faults are not counted.

## Does "created unapproved, approved later by the machine" fit `Ticket.tla`?

**Creation fits as it is**: a proposal is an idle ticket. No second initial state is needed, unlike version 1. **The approval needs its own action**, as the retry did, for a similar reason:

- `Edit` leaves an idle ticket idle, and `Approve` marks whatever text is there as approved. If the text changes after the checkers passed it, a machine calling `Approve` approves words no checker read: `TicketDoctor2.reuse`, a 4-state trace. `WorkNeedsApproval` does not notice (`TicketDoctor2.reuse-blind` passes).
- So `MachineApprove` needs a new fact, "the checkers passed the current text", which `Edit` clears. In code: approve only if the text's hash is the one the checkers read.
- `Approve` also accepts hold and parked, and ignores a halt. `MachineApprove` must accept only an idle ticket never approved before, and not while halted. It must not count as an owner approval.
- With that action, every existing invariant and property of `Ticket.tla` passes (`TicketDoctor2`, one owner approval instead of two). The machine retry is checked separately, in `TicketDoctor`; the two were not combined.
- `Ticket.tla` has no "dropped". Archiving the idle ticket would do, if an archived ticket cannot be approved again.

## TLC output

| config | expected (and got) | TLC: states | depth | time |
|---|---|---|---|---|
| Doctor2 | pass | 3439649 generated, 497840 distinct, queue empty | 37 | 13s |
| Doctor2.five | pass | 20281317 generated, 2373812 distinct, queue empty | 35 | 03min 24s |
| Doctor2.live | pass | 861585 generated, 156616 distinct, queue empty | 27 | 25s |
| Doctor2.nofair | pass | 861585 generated, 156616 distinct, queue empty | 27 | 11s |
| Doctor2.days | pass | 7954831 generated, 1177132 distinct, queue empty | 45 | 03min 28s |
| Doctor2.days4 | pass | 53924039 generated, 6498640 distinct, queue empty | 63 | 03min 20s |
| Doctor2.fewpasses | violates NoApprovalWithoutChecks | 1015 generated, 339 distinct, 218 left on queue | 8 | 00s |
| Doctor2.noapprovepin | violates NoStaleAct | 4129 generated, 1167 distinct, 696 left on queue | 9 | 00s |
| Doctor2.nobreaker | violates BreakerHolds | 893160 generated, 138192 distinct, 34171 left on queue | 18 | 03s |
| Doctor2.nosystemic | violates SystemicHolds | 478 generated, 161 distinct, 101 left on queue | 8 | 00s |
| Doctor2.repropose | violates OneFixPerPark | 3464 generated, 1041 distinct, 666 left on queue | 9 | 00s |
| Doctor2.nokill | violates ClosedMeansClosed | 253 generated, 88 distinct, 55 left on queue | 7 | 00s |
| Doctor2.noactpin | violates NoStaleAct | 50816 generated, 10073 distinct, 4696 left on queue | 12 | 01s |
| Doctor2.noorigin | violates NoFixOfFix | 23691 generated, 5276 distinct, 2760 left on queue | 11 | 01s |
| Doctor2.norecord | violates MachineRetryOnce | 3011717 generated, 417996 distinct, 134925 left on queue | 19 | 28s |
| Doctor2.nocap | violates CapHolds | 962 generated, 304 distinct, 189 left on queue | 8 | 00s |
| Doctor2.nocurrent | violates WorkIsApproved | 43987 generated, 8895 distinct, 4134 left on queue | 13 | 01s |
| Doctor2.norecord-days | violates-temporal MachineStops | 12355861 generated, 1821556 distinct, queue empty | - | 02min 06s |
| Doctor2.weak | violates-temporal Quiesces | 861585 generated, 156616 distinct, queue empty | - | 15s |
| Doctor2.notimeout | violates-temporal Quiesces | 861585 generated, 156616 distinct, queue empty | - | 16s |
| Doctor2.reach-heldretry | violates NeverHeldRetry | 25680 generated, 5562 distinct, 2811 left on queue | 11 | 01s |
| Doctor2.reach-three | violates NeverThree | 341449 generated, 54254 distinct, 16853 left on queue | 17 | 02s |
| Doctor2.reach-tripped | violates NeverTripped | 894615 generated, 138541 distinct, 34161 left on queue | 19 | 04s |
| Doctor2.reach-vetoed | violates NeverVetoed | 1008 generated, 318 distinct, 201 left on queue | 8 | 00s |
| Doctor2Steps.all13 | violates AllBound | 1634 generated, 1634 distinct, 231 left on queue | 16 | 00s |
| Doctor2Steps | pass | 1816 generated, 1816 distinct, queue empty | 16 | 00s |
| Doctor2Steps.mach5 | violates MachBound | 1526 generated, 1526 distinct, 248 left on queue | 16 | 00s |
| TicketDoctor2 | pass | 37680428 generated, 6171534 distinct, queue empty | 31 | 05min 24s |
| TicketDoctor2.reuse-blind | pass | 46454548 generated, 7652106 distinct, queue empty | 31 | 02min 22s |
| TicketDoctor2.reuse | violates MachineReadsChecks | 732 generated, 426 distinct, 350 left on queue | 5 | 00s |

The five controls asked for: `fewpasses` (K-1 passes), `noapprovepin` (parent approved again), `nobreaker`, `nosystemic`, `repropose`. The `reach-*` configs show that the breaker trips with work still wanted, a retry can be held by a fault, and a veto and three builds are reachable. The configs come from `gen2.py` and `ticket2.py`.
