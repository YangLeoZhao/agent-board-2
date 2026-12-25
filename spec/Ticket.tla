------------------------------- MODULE Ticket -------------------------------
(***************************************************************************)
(* One ticket's core loop: approve -> build -> CI -> review -> queue ->    *)
(* merge.                                                                  *)
(*                                                                         *)
(* The factory is one single-writer actor. Everything around it is        *)
(* nondeterministic: job outcomes, CI, GitHub, other people pushing,      *)
(* closing and merging, and humans approving, editing, stopping and       *)
(* halting. Versions of the spec and of the PR are abstracted to          *)
(* freshness flags: the only question ever asked of a version is "is it   *)
(* the current one?".                                                      *)
(*                                                                         *)
(* Merging is serialized. A ticket waits in "queued" for the merge slot;  *)
(* only the slot holder may update a queued/merge branch or call the      *)
(* merge. A ticket recovering from a red main (Baseline) may update once. *)
(* Queue.tla shows the slot is exclusive and that every waiter gets it.   *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    MaxWork,     \* rework cycles the change may cause per approval
    MaxEnv,      \* environment failures per approval
    MaxApprove,  \* human approvals; each resets both budgets
    MaxRetry,    \* machine retries of a parked ticket; each resets both budgets
    MaxEdit,     \* human edits of the spec
    MaxStop,     \* human stops
    MaxHalt,     \* human halts of the whole factory
    MaxPush,     \* pushes to the PR branch by anyone but the factory
    MaxAdvance,  \* merges into main by anyone else
    MaxClose,    \* the PR closed by anyone else
    MaxRed,      \* times main itself is found red
    MaxRevoke,   \* times the owner withdraws an approval on GitHub
    StrictBase,  \* GitHub refuses to merge a head that is behind main
    PinnedMerge, \* the merge call names the head SHA it was decided for
    HaltGates,   \* a halted factory issues no merge call, branch update, machine retry or birth
    RetryGuard,  \* a machine retry needs an approval that is still current
    Born,        \* the factory may create the ticket already approved
    Seats,       \* the reviewers' seats, each required or off
    Outside,     \* the seats of reviewers the factory does not run: they need not ever answer
    Asked,       \* the seats required at the start
    MaxSeat,     \* times the owner changes which seats are required
    AllSeats     \* the review ends only when every required seat has approved
ASSUME /\ {MaxWork, MaxEnv, MaxApprove, MaxRetry, MaxEdit, MaxStop, MaxHalt,
           MaxPush, MaxAdvance, MaxClose, MaxRed, MaxRevoke, MaxSeat} \subseteq Nat
       /\ {StrictBase, PinnedMerge, HaltGates, RetryGuard, Born, AllSeats} \subseteq BOOLEAN
       /\ Outside \subseteq Seats /\ Asked \subseteq Seats /\ Asked # {}

VARIABLES
    phase,      \* the factory's phase for this ticket
    job,        \* the job in flight: "none", "build" or "review"
    jobFresh,   \* the PR head has not moved since the build started
    open,       \* the seats with a review job in flight
    fresh,      \* those of them whose job is of the current diff
    approved,   \* a human approved, or it was born approved, and no human stopped it since
    specOk,     \* the approval covers the current spec text
    pr,         \* "none", "open" or "closed"
    ci,         \* CI on the current head: none, pending, pass, fail, error
    ciRetried,  \* a failed CI run on this head was already run again
    upToDate,   \* the head contains the current main
    ownerLane,  \* the current diff touches the owner's paths (CODEOWNERS)
    ownerOk,    \* the owner approved the current diff on GitHub
    yes,        \* the seats that approved the current diff
    revAt,      \* ghost: the approval number of the oldest of those approvals
    need,       \* the seats the owner requires: at least one
    pinned,     \* a merge call is out for exactly the current head
    slot,       \* this ticket holds the merge slot
    halted,     \* the factory is halted: nothing new starts
    work,       \* rework cycles used
    envs,       \* environment failures used
    nApprove, nRetry, nEdit, nStop, nHalt, nPush, nAdvance, nClose, nRed, nRevoke, nSeat,
                \* bounds on what humans, other people and the machine retry do
    mrec,       \* ghost: the facts at the moment of the merge
    breach      \* ghost: a merge call, branch update, machine retry or birth came while halted

env  == <<pr, ci, ciRetried, upToDate, ownerLane, ownerOk>>
cnt  == <<nApprove, nRetry, nEdit, nStop, nHalt, nPush, nAdvance, nClose, nRed, nRevoke, nSeat>>
vars == <<phase, job, jobFresh, open, fresh, approved, specOk, pr, ci, ciRetried, upToDate,
          ownerLane, ownerOk, yes, revAt, need, pinned, slot, halted, work, envs,
          nApprove, nRetry, nEdit, nStop, nHalt, nPush, nAdvance, nClose, nRed,
          nRevoke, nSeat, mrec, breach>>

Phases == {"idle", "build", "ci", "review", "owner", "queued", "merge",
           "merging", "merged", "hold", "parked"}
Busy == {"build", "ci", "review", "queued", "merge", "merging"}  \* ours to move
Rest == {"idle", "hold", "parked", "owner", "merged"}  \* done, or a human's turn
Current == approved /\ specOk
OwnerDone == ~ownerLane \/ ownerOk
\* Every required seat approved the current diff.
revOk == IF AllSeats THEN need \subseteq yes ELSE yes # {}
Min(a, b) == IF a < b THEN a ELSE b
NoRec == [set |-> FALSE, tested |-> FALSE, reviewed |-> FALSE,
          owner |-> FALSE, approved |-> FALSE]

TypeOK ==
    /\ phase \in Phases
    /\ job \in {"none", "build", "review"}
    /\ jobFresh \in BOOLEAN /\ approved \in BOOLEAN /\ specOk \in BOOLEAN
    /\ pr \in {"none", "open", "closed"}
    /\ ci \in {"none", "pending", "pass", "fail", "error"}
    /\ ciRetried \in BOOLEAN
    /\ upToDate \in BOOLEAN /\ ownerLane \in BOOLEAN /\ ownerOk \in BOOLEAN
    /\ open \subseteq Seats /\ fresh \subseteq open /\ yes \subseteq Seats
    /\ need \subseteq Seats /\ need # {} /\ nSeat \in 0..MaxSeat
    /\ revAt \in 0..MaxApprove /\ pinned \in BOOLEAN
    /\ slot \in BOOLEAN /\ halted \in BOOLEAN /\ breach \in BOOLEAN
    /\ work \in 0..MaxWork /\ envs \in 0..MaxEnv
    /\ nApprove \in 0..MaxApprove /\ nRetry \in 0..MaxRetry /\ nEdit \in 0..MaxEdit
    /\ nStop \in 0..MaxStop /\ nHalt \in 0..MaxHalt /\ nPush \in 0..MaxPush
    /\ nAdvance \in 0..MaxAdvance /\ nClose \in 0..MaxClose
    /\ nRed \in 0..MaxRed /\ nRevoke \in 0..MaxRevoke
    /\ mrec \in [set: BOOLEAN, tested: BOOLEAN, reviewed: BOOLEAN,
                 owner: BOOLEAN, approved: BOOLEAN]

\* A ticket starts idle, or born approved: its first build is already running
\* on an approval that is not a human's, so nApprove is 0. The factory may be
\* halted before the ticket exists, and then none is born: a birth starts work.
Init ==
    /\ \/ /\ phase = "idle" /\ job = "none" /\ jobFresh = FALSE
          /\ approved = FALSE /\ specOk = FALSE
          /\ halted = FALSE
       \/ /\ Born
          /\ phase = "build" /\ job = "build" /\ jobFresh = TRUE
          /\ approved = TRUE /\ specOk = TRUE
          /\ halted \in BOOLEAN /\ (HaltGates => ~halted)
    /\ breach = halted
    /\ pr = "none" /\ ci = "none" /\ ciRetried = FALSE /\ upToDate = TRUE
    /\ ownerLane = FALSE /\ ownerOk = FALSE
    /\ open = {} /\ fresh = {} /\ yes = {} /\ need = Asked /\ nSeat = 0
    /\ revAt = 0 /\ pinned = FALSE
    /\ slot = FALSE
    /\ work = 0 /\ envs = 0
    /\ nApprove = 0 /\ nRetry = 0 /\ nEdit = 0 /\ nStop = 0 /\ nHalt = 0
    /\ nPush = 0 /\ nAdvance = 0 /\ nClose = 0 /\ nRed = 0 /\ nRevoke = 0
    /\ mrec = NoRec

(* ---------------------------- helpers ---------------------------------- *)

\* A job never runs under the merge slot: starting or ending one gives it up.
StartBuild == /\ phase' = "build" /\ job' = "build" /\ jobFresh' = TRUE /\ slot' = FALSE
              /\ open' = {} /\ fresh' = {}

\* One review job for each seat of S, side by side: the only phase with more than one job.
Reviews(S, F) == /\ phase' = "review" /\ job' = "review" /\ jobFresh' = FALSE
                 /\ slot' = FALSE /\ open' = S /\ fresh' = F

\* Ends every job there is, a review's of the other seat too.
EndJob(p) == /\ phase' = p /\ job' = "none" /\ jobFresh' = FALSE /\ slot' = FALSE
             /\ open' = {} /\ fresh' = {}

\* The seats still to approve the current diff.
StartReview == Reviews(need \ yes, need \ yes)

\* Move without touching the job; say whether the slot is kept.
Go(p, s) == phase' = p /\ slot' = s /\ UNCHANGED <<job, jobFresh, open, fresh>>

\* The change caused another cycle: rework it, or park once the budget is spent.
Rework ==
    IF work < MaxWork
    THEN work' = work + 1 /\ StartBuild
    ELSE EndJob("parked") /\ UNCHANGED work

\* The environment failed a job: run it again (Again), or park.
EnvRetry(Again) ==
    IF envs < MaxEnv
    THEN envs' = envs + 1 /\ Again
    ELSE EndJob("parked") /\ UNCHANGED envs

\* A new head: CI starts over, and so does its one free retry.
NewHead == ci' = "pending" /\ ciRetried' = FALSE

\* Human input is applied between merge calls only: a command that arrives
\* while a merge call is out is queued until the call returns.
HumanTurn == phase \notin {"merging", "merged"}

\* An edit or a stop cancels the job in flight at once.
Hold == EndJob(IF phase \in {"idle", "parked"} THEN phase ELSE "hold")

\* A build from the start: new budgets, and a new review. A closed PR is
\* abandoned: the build opens a new one.
Restart ==
    /\ work' = 0 /\ envs' = 0 /\ yes' = {}
    /\ StartBuild
    /\ IF pr = "closed"
       THEN /\ pr' = "none" /\ ci' = "none" /\ ciRetried' = FALSE
            /\ upToDate' = TRUE /\ ownerLane' = FALSE /\ ownerOk' = FALSE
            /\ pinned' = FALSE
       ELSE UNCHANGED <<env, pinned>>

(* ----------------------------- humans ---------------------------------- *)

Approve ==
    /\ phase \in {"idle", "hold", "parked"}
    /\ nApprove < MaxApprove
    /\ nApprove' = nApprove + 1
    /\ approved' = TRUE /\ specOk' = TRUE
    /\ Restart
    /\ UNCHANGED <<nRetry, nEdit, nStop, nHalt, nPush, nAdvance, nClose, nRed,
                   nRevoke, revAt, halted, need, mrec, breach, nSeat>>

Edit ==
    /\ HumanTurn /\ nEdit < MaxEdit
    /\ nEdit' = nEdit + 1 /\ specOk' = FALSE
    /\ Hold
    /\ UNCHANGED <<approved, env, yes, revAt, pinned, halted, need, work, envs,
                   nApprove, nRetry, nStop, nHalt, nPush, nAdvance, nClose,
                   nRed, nRevoke, mrec, breach, nSeat>>

Stop ==
    /\ HumanTurn /\ approved /\ nStop < MaxStop
    /\ nStop' = nStop + 1 /\ approved' = FALSE
    /\ Hold
    /\ UNCHANGED <<specOk, env, yes, revAt, pinned, halted, need, work, envs,
                   nApprove, nRetry, nEdit, nHalt, nPush, nAdvance, nClose,
                   nRed, nRevoke, mrec, breach, nSeat>>

\* The owner halts the whole factory. Work in flight may finish; nothing new
\* that spends CI or changes the repository starts until Resume.
Halt ==
    /\ ~halted /\ nHalt < MaxHalt
    /\ nHalt' = nHalt + 1 /\ halted' = TRUE
    /\ UNCHANGED <<phase, job, jobFresh, open, fresh, approved, specOk, env,
                   yes, revAt, need, pinned, slot, work, envs, nApprove, nRetry,
                   nEdit, nStop, nPush, nAdvance, nClose, nRed, nRevoke, mrec,
                   breach, nSeat>>

Resume ==
    /\ halted /\ halted' = FALSE
    /\ UNCHANGED <<phase, job, jobFresh, open, fresh, approved, specOk, env,
                   yes, revAt, need, pinned, slot, work, envs, cnt, mrec,
                   breach>>

\* The owner says which seats are required: one setting for the whole factory, applied
\* between merge calls. A seat turned off is waited for no more; one turned on is asked
\* before any merge call that follows, wherever the ticket stands.
SetSeats ==
    /\ HumanTurn /\ nSeat < MaxSeat /\ nSeat' = nSeat + 1
    /\ \E N \in SUBSET Seats \ {{}, need}:
        /\ need' = N
        /\ IF phase # "review" THEN UNCHANGED <<phase, job, jobFresh, open, fresh, slot>>
           ELSE IF N \subseteq yes THEN EndJob("queued")
           ELSE Reviews(N \ yes, (fresh \cap N) \cup ((N \ yes) \ open))
    /\ UNCHANGED <<approved, specOk, env, yes, revAt, pinned, halted, work, envs,
                   nApprove, nRetry, nEdit, nStop, nHalt, nPush, nAdvance, nClose, nRed,
                   nRevoke, mrec, breach>>

\* The code owner approves the PR's current diff on GitHub.
OwnerApprove ==
    /\ ownerLane /\ pr = "open" /\ ~ownerOk /\ phase # "merged"
    /\ ownerOk' = TRUE
    /\ UNCHANGED <<phase, job, jobFresh, open, fresh, approved, specOk, pr, ci,
                   ciRetried, upToDate, ownerLane, yes, revAt, pinned, slot,
                   halted, need, work, envs, cnt, mrec, breach>>

\* The owner withdraws that approval on GitHub. Like every human input, it
\* is applied between merge calls: GitHub itself settles a race with one.
OwnerRevoke ==
    /\ ownerLane /\ pr = "open" /\ ownerOk /\ HumanTurn
    /\ nRevoke < MaxRevoke /\ nRevoke' = nRevoke + 1
    /\ ownerOk' = FALSE
    /\ UNCHANGED <<phase, job, jobFresh, open, fresh, approved, specOk, pr, ci,
                   ciRetried, upToDate, ownerLane, yes, revAt, pinned, slot,
                   halted, need, work, envs, nApprove, nRetry, nEdit, nStop,
                   nHalt, nPush, nAdvance, nClose, nRed, mrec, breach, nSeat>>

(* ------------------- job outcomes, as the runner observes them ---------- *)

\* The runner pushed one commit, compare-and-swap on the head the job started from.
BuildPush ==
    /\ job = "build" /\ jobFresh /\ pr # "closed"
    /\ pr' = "open" /\ NewHead
    /\ upToDate' \in BOOLEAN /\ ownerLane' \in BOOLEAN
    /\ ownerOk' = FALSE /\ yes' = {} /\ pinned' = FALSE
    /\ EndJob("ci")
    /\ UNCHANGED <<approved, specOk, revAt, halted, need, work, envs, cnt, mrec,
                   breach>>

\* The session ended with nothing to push.
BuildNoChange ==
    /\ job = "build" /\ pr # "closed"
    /\ IF pr = "open"
       THEN EndJob("ci") /\ UNCHANGED work  \* the current head stays the candidate
       ELSE Rework
    /\ UNCHANGED <<approved, specOk, env, yes, revAt, pinned, halted, need,
                   envs, cnt, mrec, breach>>

\* The session failed: time limit, crash, or output the runner rejects.
BuildFail ==
    /\ job = "build" /\ pr # "closed"
    /\ Rework
    /\ UNCHANGED <<approved, specOk, env, yes, revAt, pinned, halted, need,
                   envs, cnt, mrec, breach>>

\* The lease ended without a result: clone, sandbox or network failure, a
\* dead runner, or the push lost its compare-and-swap.
BuildEnvFail ==
    /\ job = "build" /\ pr # "closed"
    /\ EnvRetry(StartBuild)
    /\ UNCHANGED <<approved, specOk, env, yes, revAt, pinned, halted, need,
                   work, cnt, mrec, breach>>

\* GitHub refused the push because it changes a file under .github/workflows/
\* and the builder App lacks the workflows permission: hand the ticket to the
\* owner immediately without spending environment retries.
BuildWorkflow ==
    /\ job = "build" /\ pr # "closed"
    /\ EndJob("parked")
    /\ UNCHANGED <<approved, specOk, env, yes, revAt, pinned, halted, need,
                   work, envs, cnt, mrec, breach>>

\* The runner found the model token in what the build produced: park the
\* ticket for the owner without reworking.
BuildLeak ==
    /\ job = "build" /\ pr # "closed"
    /\ EndJob("parked")
    /\ UNCHANGED <<approved, specOk, env, yes, revAt, pinned, halted, need,
                   work, envs, cnt, mrec, breach>>

\* A verdict counts only for the diff its review job is of. An old one sends the
\* ticket back to CI, and ends the other seat's job with it.
ReviewApprove(r) ==
    /\ r \in open /\ pr = "open"
    /\ IF r \in fresh
       THEN /\ yes' = yes \cup {r}
            /\ revAt' = IF yes = {} THEN nApprove ELSE Min(revAt, nApprove)
            /\ IF ~AllSeats \/ need \subseteq yes \cup {r}
               THEN EndJob("queued")
               ELSE Reviews(open \ {r}, fresh \ {r})
       ELSE EndJob("ci") /\ UNCHANGED <<yes, revAt>>
    /\ UNCHANGED <<approved, specOk, env, pinned, halted, need, work, envs, cnt, mrec,
                   breach>>

\* The first "changes" on the current diff wins: one rework, and no seat is waited for.
ReviewChanges(r) ==
    /\ r \in open /\ pr = "open"
    /\ IF r \in fresh THEN Rework ELSE EndJob("ci") /\ UNCHANGED work
    /\ UNCHANGED <<approved, specOk, env, yes, revAt, pinned, halted, need, envs,
                   cnt, mrec, breach>>

\* The review produced no verdict: a dead runner, or a failed session. That seat's
\* job runs again, on the current diff and the ticket's one budget; the other seat's goes
\* on, or starts if a push has voided what that seat had approved.
ReviewEnvFail(r) ==
    /\ r \in open /\ pr = "open"
    /\ EnvRetry(Reviews(need \ yes, fresh \cup {r} \cup ((need \ yes) \ open)))
    /\ UNCHANGED <<approved, specOk, env, yes, revAt, pinned, halted, need, work,
                   cnt, mrec, breach>>

\* The runner found the model token in what the review produced: park the
\* ticket for the owner without retrying.
ReviewLeak(r) ==
    /\ r \in open /\ pr = "open"
    /\ EndJob("parked")
    /\ UNCHANGED <<approved, specOk, env, yes, revAt, pinned, halted, need, work,
                   envs, cnt, mrec, breach>>

\* CI finishes on the current head. It may be flaky: any result can come.
\* "error" is a run that never judged the code: timed out, cancelled, no runner.
CIDone ==
    /\ ci = "pending"
    /\ ci' \in {"pass", "fail", "error"}
    /\ UNCHANGED <<phase, job, jobFresh, open, fresh, approved, specOk, pr,
                   ciRetried, upToDate, ownerLane, ownerOk, yes, revAt, pinned,
                   slot, halted, need, work, envs, cnt, mrec, breach>>

(* ------------------------- the factory's steps -------------------------- *)

\* CI passed: review it, or go on towards the merge.
CiPass ==
    /\ phase = "ci" /\ pr = "open" /\ ci = "pass"
    /\ \/ ~revOk /\ StartReview
       \/ revOk /\ slot /\ Go("merge", TRUE)   \* our own branch update passed
       \/ revOk /\ ~slot /\ Go("queued", FALSE)
    /\ UNCHANGED <<approved, specOk, env, yes, revAt, pinned, halted, need,
                   work, envs, cnt, mrec, breach>>

\* The first failure on a head is free: run CI once more on the same head.
CiRetry ==
    /\ phase = "ci" /\ pr = "open" /\ ci = "fail" /\ ~ciRetried /\ ~halted
    /\ ci' = "pending" /\ ciRetried' = TRUE
    /\ UNCHANGED <<phase, job, jobFresh, open, fresh, approved, specOk, pr,
                   upToDate, ownerLane, ownerOk, yes, revAt, pinned, slot,
                   halted, need, work, envs, cnt, mrec, breach>>

\* It failed twice and main is green: the change is at fault.
CiBlame ==
    /\ phase = "ci" /\ pr = "open" /\ ci = "fail" /\ ciRetried
    /\ Rework
    /\ UNCHANGED <<approved, specOk, env, yes, revAt, pinned, halted, need,
                   envs, cnt, mrec, breach>>

\* A failure arrived while main itself is red: the ticket is not charged. The
\* result is thrown away and the factory halts until the owner resumes it.
Baseline ==
    /\ phase = "ci" /\ pr = "open" /\ ci = "fail"
    /\ nRed < MaxRed /\ nRed' = nRed + 1
    /\ halted' = TRUE /\ ci' = "none" /\ ciRetried' = FALSE
    /\ UNCHANGED <<phase, job, jobFresh, open, fresh, approved, specOk, pr,
                   upToDate, ownerLane, ownerOk, yes, revAt, need, pinned, slot,
                   work, envs, nApprove, nRetry, nEdit, nStop, nHalt, nPush,
                   nAdvance, nClose, nRevoke, mrec, breach, nSeat>>

\* CI itself broke: run it again on the environment budget, or park. A head
\* behind main gets no rerun: UpdateBranch brings main in, on the same budget.
CiEnv ==
    /\ phase = "ci" /\ pr = "open" /\ ci = "error"
    /\ IF envs < MaxEnv
       THEN /\ upToDate /\ ~halted /\ envs' = envs + 1 /\ ci' = "pending"
            /\ UNCHANGED <<phase, job, jobFresh, open, fresh, slot>>
       ELSE EndJob("parked") /\ UNCHANGED <<envs, ci>>
    /\ UNCHANGED <<approved, specOk, pr, ciRetried, upToDate, ownerLane,
                   ownerOk, yes, revAt, pinned, halted, need, work, cnt, mrec,
                   breach>>

\* A result was thrown away (Baseline): ask for CI again when up to date.
\* If main moved, UpdateBranch brings main in instead.
CiAgain ==
    /\ phase = "ci" /\ pr = "open" /\ ci = "none" /\ upToDate /\ ~halted
    /\ ci' = "pending"
    /\ UNCHANGED <<phase, job, jobFresh, open, fresh, approved, specOk, pr,
                   ciRetried, upToDate, ownerLane, ownerOk, yes, revAt, pinned,
                   slot, halted, need, work, envs, cnt, mrec, breach>>

\* The head moved while waiting: give up the place and wait for CI on it.
Unqueue ==
    /\ phase \in {"queued", "owner", "merge"} /\ pr = "open" /\ ci # "pass"
    /\ Go("ci", FALSE)
    /\ UNCHANGED <<approved, specOk, env, yes, revAt, pinned, halted, need,
                   work, envs, cnt, mrec, breach>>

\* Defensive: the review no longer covers the diff.
NeedReview ==
    /\ phase \in {"queued", "merge"} /\ pr = "open" /\ ci = "pass" /\ ~revOk
    /\ StartReview
    /\ UNCHANGED <<approved, specOk, env, yes, revAt, pinned, halted, need,
                   work, envs, cnt, mrec, breach>>

\* The diff changed under the reviews, and no seat the factory runs is left to
\* report it: go back to CI, or the ticket would wait for a verdict nobody owes.
ReviewMoved ==
    /\ phase = "review" /\ pr = "open" /\ fresh = {} /\ open \subseteq Outside
    /\ EndJob("ci")
    /\ UNCHANGED <<approved, specOk, env, yes, revAt, pinned, halted, need, work,
                   envs, cnt, mrec, breach>>

\* The owner's approval is missing: wait for the owner, outside the queue.
ToOwner ==
    /\ phase \in {"queued", "merge"} /\ pr = "open" /\ ci = "pass" /\ revOk
    /\ ~OwnerDone
    /\ Go("owner", FALSE)
    /\ UNCHANGED <<approved, specOk, env, yes, revAt, pinned, halted, need,
                   work, envs, cnt, mrec, breach>>

FromOwner ==
    /\ phase = "owner" /\ pr = "open" /\ ci = "pass" /\ OwnerDone
    /\ Go("queued", FALSE)
    /\ UNCHANGED <<approved, specOk, env, yes, revAt, pinned, halted, need,
                   work, envs, cnt, mrec, breach>>

\* The merge slot is free and this ticket is first in line. When that happens
\* is up to the other tickets; Queue.tla shows it always does (NoStarve).
SlotGrant ==
    /\ phase = "queued" /\ pr = "open" /\ ci = "pass" /\ revOk /\ OwnerDone
    /\ ~halted
    /\ Go("merge", TRUE)
    /\ UNCHANGED <<approved, specOk, env, yes, revAt, pinned, halted, need,
                   work, envs, cnt, mrec, breach>>

\* Ready for a branch update: either the slot holder before merging, or a
\* ticket in ci whose head is behind main and has no result to judge: after
\* Baseline, a first failure, or a CI error (GitHub starts no CI for a PR that
\* conflicts with main). Waiting tickets in queued/owner never update.
NeedsUpdate ==
    /\ pr = "open" /\ ~upToDate
    /\ \/ phase = "merge" /\ ci = "pass" /\ revOk /\ OwnerDone
       \/ phase = "ci" /\ ci = "none"
       \/ phase = "ci" /\ ci = "fail" /\ ~ciRetried
       \/ phase = "ci" /\ ci = "error" /\ envs < MaxEnv

\* Bring main into the PR: a new head with the same own diff, so the review
\* stands, and CI runs again. GitHub may dismiss the owner's approval.
\* After a CI error the new run costs an environment retry, as CiEnv's does:
\* uncharged, errors and a moving main could repeat for ever.
UpdateBranch ==
    /\ NeedsUpdate
    /\ HaltGates => ~halted
    /\ breach' = (breach \/ halted)
    /\ \/ /\ upToDate' = TRUE /\ NewHead /\ pinned' = FALSE
          /\ ownerOk' \in {ownerOk, FALSE}
          /\ Go("ci", slot)
          /\ envs' = IF ci = "error" THEN envs + 1 ELSE envs
          /\ UNCHANGED work
       \/ /\ Rework  \* a conflict: a build resolves it
          /\ UNCHANGED <<upToDate, ci, ciRetried, pinned, ownerOk, envs>>
    /\ UNCHANGED <<approved, specOk, pr, ownerLane, yes, revAt, halted, need,
                   cnt, mrec>>

\* GitHub fails to update the branch for a reason the factory does not model.
\* That is an environment failure: try again on that budget, then park.
UpdateError ==
    /\ NeedsUpdate
    /\ HaltGates => ~halted
    /\ breach' = (breach \/ halted)
    /\ IF envs < MaxEnv
       THEN envs' = envs + 1 /\ UNCHANGED <<phase, job, jobFresh, open, fresh,
                                            slot>>
       ELSE Go("parked", FALSE) /\ UNCHANGED envs
    /\ UNCHANGED <<approved, specOk, env, yes, revAt, pinned, halted, need,
                   work, cnt, mrec>>

\* The merge call names the head SHA. Note what is NOT checked here: the
\* approval. Edits and stops cancel work instead (Hold), and the invariants
\* below show that suffices.
RequestMerge ==
    /\ phase = "merge" /\ pr = "open" /\ ci = "pass" /\ revOk /\ upToDate
    /\ OwnerDone
    /\ HaltGates => ~halted
    /\ pinned' = TRUE /\ breach' = (breach \/ halted)
    /\ Go("merging", TRUE)
    /\ UNCHANGED <<approved, specOk, env, yes, revAt, halted, need, work, envs,
                   cnt, mrec>>

\* A parked ticket builds once more without a human, on the approval it has. So
\* it is not an approval: it neither renews one an edit or a stop withdrew
\* (RetryGuard) nor counts as one. When it is due is decided outside this module.
MachineRetry ==
    /\ phase = "parked"
    /\ nRetry < MaxRetry /\ nRetry' = nRetry + 1
    /\ RetryGuard => Current
    /\ HaltGates => ~halted
    /\ breach' = (breach \/ halted)
    /\ Restart
    /\ UNCHANGED <<approved, specOk, revAt, halted, need, nApprove, nEdit,
                   nStop, nHalt, nPush, nAdvance, nClose, nRed, nRevoke, mrec,
                   nSeat>>

\* Negative control, put in MachineRetry's place by Ticket.renewing.cfg.
RenewingRetry ==
    /\ phase = "parked"
    /\ nRetry < MaxRetry /\ nRetry' = nRetry + 1
    /\ approved' = TRUE /\ specOk' = TRUE
    /\ Restart
    /\ UNCHANGED <<revAt, halted, need, nApprove, nEdit, nStop, nHalt, nPush,
                   nAdvance, nClose, nRed, nRevoke, mrec, breach, nSeat>>

PrClosed ==
    /\ phase \in {"build", "ci", "review", "owner", "queued", "merge"}
    /\ pr = "closed"
    /\ EndJob("parked")
    /\ UNCHANGED <<approved, specOk, env, yes, revAt, pinned, halted, need,
                   work, envs, cnt, mrec, breach>>

(* ------------------------- GitHub answers a merge ----------------------- *)

MergeAllowed ==
    /\ pr = "open"
    /\ PinnedMerge => pinned
    /\ StrictBase => upToDate

MergeOk ==
    /\ phase = "merging" /\ MergeAllowed
    /\ pinned' = FALSE
    /\ Go("merged", FALSE)
    /\ mrec' = [set |-> TRUE,
                tested |-> (ci = "pass" /\ upToDate),
                reviewed |-> (need \subseteq yes /\ revAt = nApprove),
                owner |-> OwnerDone,
                approved |-> Current]
    /\ UNCHANGED <<approved, specOk, env, yes, revAt, halted, need, work, envs,
                   cnt, breach>>

\* GitHub refuses because the PR is no longer what the call was decided for.
MergeRefused ==
    /\ phase = "merging" /\ ~MergeAllowed
    /\ pinned' = FALSE
    /\ IF pr = "open" THEN Go("merge", TRUE) ELSE Go("parked", FALSE)
    /\ UNCHANGED <<approved, specOk, env, yes, revAt, halted, need, work, envs,
                   cnt, mrec, breach>>

\* GitHub refuses, or fails, for a reason the factory does not model. That is
\* an environment failure: try again on that budget, then park.
MergeError ==
    /\ phase = "merging" /\ MergeAllowed
    /\ pinned' = FALSE
    /\ IF envs < MaxEnv
       THEN envs' = envs + 1 /\ Go("merge", TRUE)
       ELSE Go("parked", FALSE) /\ UNCHANGED envs
    /\ UNCHANGED <<approved, specOk, env, yes, revAt, halted, need, work, cnt,
                   mrec, breach>>

(* ------------------------------ others ---------------------------------- *)

\* Anyone but the factory pushes to the PR branch (a person, or a zombie job).
OtherPush ==
    /\ pr = "open" /\ phase # "merged" /\ nPush < MaxPush
    /\ nPush' = nPush + 1
    /\ NewHead /\ upToDate' \in BOOLEAN /\ ownerLane' \in BOOLEAN
    /\ ownerOk' = FALSE /\ yes' = {} /\ pinned' = FALSE /\ jobFresh' = FALSE /\ fresh' = {}
    /\ UNCHANGED <<phase, job, open, approved, specOk, pr, revAt, slot, halted, need,
                   work, envs, nApprove, nRetry, nEdit, nStop, nHalt, nAdvance,
                   nClose, nRed, nRevoke, mrec, breach, nSeat>>

MainAdvances ==
    /\ phase # "merged" /\ nAdvance < MaxAdvance
    /\ nAdvance' = nAdvance + 1 /\ upToDate' = FALSE
    /\ UNCHANGED <<phase, job, jobFresh, open, fresh, approved, specOk, pr, ci,
                   ciRetried, ownerLane, ownerOk, yes, revAt, pinned, slot,
                   halted, need, work, envs, nApprove, nRetry, nEdit, nStop,
                   nHalt, nPush, nClose, nRed, nRevoke, mrec, breach, nSeat>>

OtherClose ==
    /\ pr = "open" /\ phase # "merged" /\ nClose < MaxClose
    /\ nClose' = nClose + 1 /\ pr' = "closed"
    /\ UNCHANGED <<phase, job, jobFresh, open, fresh, approved, specOk, ci,
                   ciRetried, upToDate, ownerLane, ownerOk, yes, revAt, pinned,
                   slot, halted, need, work, envs, nApprove, nRetry, nEdit,
                   nStop, nHalt, nPush, nAdvance, nRed, nRevoke, mrec, breach,
                   nSeat>>

\* CODEOWNERS on main changes so an open PR enters or leaves the owner lane
\* without its head moving. Applied between merge calls, like OwnerRevoke:
\* GitHub's code-owner rule settles a race with an in-flight merge.
OwnerLaneChange ==
    /\ pr = "open" /\ HumanTurn /\ nPush < MaxPush
    /\ nPush' = nPush + 1
    /\ ownerLane' = ~ownerLane /\ ownerOk' = FALSE
    /\ UNCHANGED <<phase, job, jobFresh, open, fresh, approved, specOk, pr, ci,
                   ciRetried, upToDate, yes, revAt, pinned, slot, halted, need,
                   work, envs, nApprove, nRetry, nEdit, nStop, nHalt, nAdvance,
                   nClose, nRed, nRevoke, mrec, breach, nSeat>>

\* Only reviewers outside the factory are left to answer, about the current diff: the
\* factory has no step to take. The answer, or the owner, moves the ticket.
Silent == phase = "review" /\ open \subseteq Outside /\ fresh # {}

\* Done, or waiting on a human: stuttering here is not a deadlock.
Wait == (phase \in Rest \/ halted \/ Silent) /\ UNCHANGED vars

(* ------------------------------ spec ------------------------------------ *)

BuildEnds  == BuildPush \/ BuildNoChange \/ BuildFail \/ BuildEnvFail \/ BuildWorkflow \/ BuildLeak
ReviewEnd(r) == ReviewApprove(r) \/ ReviewChanges(r) \/ ReviewEnvFail(r) \/ ReviewLeak(r)
ReviewEnds == \E r \in Seats: ReviewEnd(r)
Factory    == CiPass \/ CiRetry \/ CiBlame \/ Baseline \/ CiEnv \/ CiAgain
              \/ Unqueue \/ NeedReview \/ ReviewMoved \/ ToOwner \/ FromOwner \/ SlotGrant
              \/ UpdateBranch \/ UpdateError \/ RequestMerge \/ PrClosed
Answer     == MergeOk \/ MergeRefused \/ MergeError

Next ==
    \/ Approve \/ Edit \/ Stop \/ Halt \/ Resume \/ SetSeats \/ OwnerApprove \/ OwnerRevoke
    \/ BuildEnds \/ ReviewEnds \/ CIDone
    \/ Factory \/ MachineRetry \/ Answer
    \/ OtherPush \/ MainAdvances \/ OtherClose \/ OwnerLaneChange
    \/ Wait

\* Jobs, CI, GitHub and the factory always answer eventually. Humans and
\* other people never have to act, and a machine retry never has to come.
Spec == /\ Init /\ [][Next]_vars
        /\ WF_vars(BuildEnds) /\ (\A r \in Seats \ Outside: WF_vars(ReviewEnd(r)))
        /\ WF_vars(CIDone)
        /\ WF_vars(Factory) /\ WF_vars(Answer)

\* Negative control: without fairness on Factory, approved work never settles.
SpecNoFactory == /\ Init /\ [][Next]_vars
                 /\ WF_vars(BuildEnds) /\ (\A r \in Seats \ Outside: WF_vars(ReviewEnd(r)))
                 /\ WF_vars(CIDone)
                 /\ WF_vars(Answer)

(* --------------------------- properties --------------------------------- *)

MainGreen     == mrec.set => mrec.tested    \* the merged tree passed CI
ReviewedMerge == mrec.set => mrec.reviewed  \* reviewed, under this approval
OwnerMerge    == mrec.set => mrec.owner     \* the owner's paths need the owner
ApprovedMerge == mrec.set => mrec.approved  \* the approval was current
WorkNeedsApproval == phase \in Busy \cup {"owner"} => Current
OneJob == /\ (job = "build") <=> (phase = "build")
          /\ (job = "review") <=> (phase = "review")
\* Only a review has more than one job, one for each seat; every other phase has at most one.
OneJobElsewhere == phase # "review" => open = {}
\* In review some seat is asked, and only required seats that have not approved: one that is
\* off is never waited for. Once any job is of the current diff, none of them is left out.
SeatJobs == phase = "review" =>
    /\ open # {} /\ open \subseteq need \ yes
    /\ fresh # {} => open = need \ yes
MergeRecorded == (phase = "merged") <=> mrec.set
\* The slot is held exactly while deciding or merging, or while CI runs on
\* the factory's own branch update.
SlotShape == /\ phase \in {"merge", "merging"} => slot
             /\ slot => phase \in {"merge", "ci", "merging"}
NoHaltBreach == ~breach  \* no merge call, branch update, machine retry or birth while halted

\* Every run ends at rest, or halted by a human: no livelock, no deadlock.
Settles == <>[](phase \in Rest \/ halted)
\* With a seat outside the factory a run may also end waiting for that seat, and for
\* nothing else. Without one this is Settles.
SettlesOrAsks == <>[](phase \in Rest \/ halted \/ Silent)
MergedStays == [][phase = "merged" => phase' = "merged"]_vars
\* Only SlotGrant can give a ticket the merge slot.
SlotFromGrant == [][(~slot /\ slot') => (phase = "queued" /\ phase' = "merge")]_vars

\* Once an edit or a stop ended an approval, only an owner's gives a new one: a
\* machine retry never renews it.
OnlyOwnerRenews == [][(~Current /\ Current') => nApprove' = nApprove + 1]_vars

\* Reachability: TLC must find a state violating this (an owner-lane merge).
NeverOwnerMerge == ~(mrec.set /\ ownerLane)
=============================================================================
