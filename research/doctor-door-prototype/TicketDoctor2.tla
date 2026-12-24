------------------------------- MODULE TicketDoctor2 -------------------------------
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
EXTENDS Naturals

CONSTANTS
    MaxWork,     \* rework cycles the change may cause per approval
    MaxEnv,      \* environment failures per approval
    MaxApprove,  \* human approvals; each resets both budgets
    MaxEdit,     \* human edits of the spec
    MaxStop,     \* human stops
    MaxHalt,     \* human halts of the whole factory
    MaxPush,     \* pushes to the PR branch by anyone but the factory
    MaxAdvance,  \* merges into main by anyone else
    MaxClose,    \* the PR closed by anyone else
    MaxRed,      \* times main itself is found red
    MaxRevoke,   \* times the owner withdraws an approval on GitHub
    Mode,        \* "own": MachineApprove; "reuse": the machine calls Approve's effects
    StrictBase,  \* GitHub refuses to merge a head that is behind main
    PinnedMerge, \* the merge call names the head SHA it was decided for
    HaltGates    \* a halted factory issues no merge call or branch update
ASSUME /\ {MaxWork, MaxEnv, MaxApprove, MaxEdit, MaxStop, MaxHalt, MaxPush,
           MaxAdvance, MaxClose, MaxRed, MaxRevoke} \subseteq Nat
       /\ {StrictBase, PinnedMerge, HaltGates} \subseteq BOOLEAN

VARIABLES
    phase,      \* the factory's phase for this ticket
    job,        \* the job in flight: "none", "build" or "review"
    jobFresh,   \* the PR head has not moved since the job started
    approved,   \* a human approved, and has not stopped it since
    specOk,     \* the approval covers the current spec text
    pr,         \* "none", "open" or "closed"
    ci,         \* CI on the current head: none, pending, pass, fail, error
    ciRetried,  \* a failed CI run on this head was already run again
    upToDate,   \* the head contains the current main
    ownerLane,  \* the current diff touches the owner's paths (CODEOWNERS)
    ownerOk,    \* the owner approved the current diff on GitHub
    revOk,      \* the factory's review approved the current diff
    revAt,      \* ghost: the approval number under which that review ran
    pinned,     \* a merge call is out for exactly the current head
    slot,       \* this ticket holds the merge slot
    halted,     \* the factory is halted: nothing new starts
    work,       \* rework cycles used
    envs,       \* environment failures used
    nApprove, nEdit, nStop, nHalt, nPush, nAdvance, nClose, nRed, nRevoke,
                \* bounds on what humans and other people do
    mrec,       \* ghost: the facts at the moment of the merge
    checked,    \* all checkers passed the current text of this proposal
    passed,     \* the checkers passed this proposal once, whatever its text now
    unread,     \* ghost: the machine approved a text the checkers did not pass
    breach      \* ghost: a merge call or branch update was issued while halted

env  == <<pr, ci, ciRetried, upToDate, ownerLane, ownerOk>>
cnt  == <<nApprove, nEdit, nStop, nHalt, nPush, nAdvance, nClose, nRed, nRevoke>>
vars == <<phase, job, jobFresh, approved, specOk, pr, ci, ciRetried, upToDate,
          ownerLane, ownerOk, revOk, revAt, pinned, slot, halted, work, envs,
          nApprove, nEdit, nStop, nHalt, nPush, nAdvance, nClose, nRed, nRevoke,
          mrec, breach, checked, passed, unread>>

Phases == {"idle", "build", "ci", "review", "owner", "queued", "merge",
           "merging", "merged", "hold", "parked"}
Busy == {"build", "ci", "review", "queued", "merge", "merging"}  \* ours to move
Rest == {"idle", "hold", "parked", "owner", "merged"}  \* done, or a human's turn
Current == approved /\ specOk
OwnerDone == ~ownerLane \/ ownerOk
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
    /\ revOk \in BOOLEAN /\ revAt \in 0..MaxApprove /\ pinned \in BOOLEAN
    /\ slot \in BOOLEAN /\ halted \in BOOLEAN /\ breach \in BOOLEAN
    /\ work \in 0..MaxWork /\ envs \in 0..MaxEnv
    /\ nApprove \in 0..MaxApprove /\ nEdit \in 0..MaxEdit
    /\ nStop \in 0..MaxStop /\ nHalt \in 0..MaxHalt /\ nPush \in 0..MaxPush
    /\ nAdvance \in 0..MaxAdvance /\ nClose \in 0..MaxClose
    /\ nRed \in 0..MaxRed /\ nRevoke \in 0..MaxRevoke
    /\ mrec \in [set: BOOLEAN, tested: BOOLEAN, reviewed: BOOLEAN,
                 owner: BOOLEAN, approved: BOOLEAN]

Init ==
    /\ phase = "idle" /\ job = "none" /\ jobFresh = FALSE
    /\ approved = FALSE /\ specOk = FALSE
    /\ pr = "none" /\ ci = "none" /\ ciRetried = FALSE /\ upToDate = TRUE
    /\ ownerLane = FALSE /\ ownerOk = FALSE
    /\ revOk = FALSE /\ revAt = 0 /\ pinned = FALSE
    /\ slot = FALSE /\ halted = FALSE /\ breach = FALSE
    /\ work = 0 /\ envs = 0
    /\ nApprove = 0 /\ nEdit = 0 /\ nStop = 0 /\ nHalt = 0
    /\ nPush = 0 /\ nAdvance = 0 /\ nClose = 0 /\ nRed = 0 /\ nRevoke = 0
    /\ mrec = NoRec /\ checked = FALSE /\ passed = FALSE /\ unread = FALSE

(* ---------------------------- helpers ---------------------------------- *)

\* A job never runs under the merge slot: starting or ending one gives it up.
StartJob(k) == phase' = k /\ job' = k /\ jobFresh' = TRUE /\ slot' = FALSE

EndJob(p) == phase' = p /\ job' = "none" /\ jobFresh' = FALSE /\ slot' = FALSE

\* Move without touching the job; say whether the slot is kept.
Go(p, s) == phase' = p /\ slot' = s /\ UNCHANGED <<job, jobFresh>>

\* The change caused another cycle: rework it, or park once the budget is spent.
Rework ==
    IF work < MaxWork
    THEN work' = work + 1 /\ StartJob("build")
    ELSE EndJob("parked") /\ UNCHANGED work

\* The environment failed a job of kind k: run it again, or park.
EnvRetry(k) ==
    IF envs < MaxEnv
    THEN envs' = envs + 1 /\ StartJob(k)
    ELSE EndJob("parked") /\ UNCHANGED envs

\* A new head: CI starts over, and so does its one free retry.
NewHead == ci' = "pending" /\ ciRetried' = FALSE

\* Human input is applied between merge calls only: a command that arrives
\* while a merge call is out is queued until the call returns.
HumanTurn == phase \notin {"merging", "merged"}

\* An edit or a stop cancels the job in flight at once.
Hold == EndJob(IF phase \in {"idle", "parked"} THEN phase ELSE "hold")

(* ----------------------------- humans ---------------------------------- *)

Approve ==
    /\ phase \in {"idle", "hold", "parked"}
    /\ nApprove < MaxApprove
    /\ nApprove' = nApprove + 1
    /\ approved' = TRUE /\ specOk' = TRUE
    /\ work' = 0 /\ envs' = 0 /\ revOk' = FALSE  \* a new approval needs a new review
    /\ StartJob("build")
    /\ IF pr = "closed"  \* a closed PR is abandoned: the build opens a new one
       THEN /\ pr' = "none" /\ ci' = "none" /\ ciRetried' = FALSE
            /\ upToDate' = TRUE /\ ownerLane' = FALSE /\ ownerOk' = FALSE
            /\ pinned' = FALSE
       ELSE UNCHANGED <<env, pinned>>
    /\ UNCHANGED <<nEdit, nStop, nHalt, nPush, nAdvance, nClose, nRed, nRevoke,
                   revAt, halted, mrec, breach, checked, passed, unread>>

\* All checkers passed the text as it is now.
ChecksPass ==
    /\ phase = "idle" /\ nApprove = 0 /\ ~checked /\ checked' = TRUE /\ passed' = TRUE
    /\ UNCHANGED <<phase, job, jobFresh, approved, specOk, env, revOk, revAt,
                   pinned, slot, halted, work, envs, cnt, mrec, breach, unread>>

\* The machine approves a proposal: only a first approval, only from idle.
\* In "reuse" mode it calls Approve once it has the passes, whatever the text is now.
MachineApprove ==
    /\ phase = "idle" /\ nApprove = 0 /\ ~halted
    /\ Mode = "own" => checked
    /\ Mode = "reuse" => passed
    /\ unread' = (unread \/ ~checked)
    /\ approved' = TRUE /\ specOk' = TRUE
    /\ StartJob("build")
    /\ UNCHANGED <<env, revOk, revAt, pinned, halted, work, envs, cnt, mrec,
                   breach, checked, passed>>

Edit ==
    /\ HumanTurn /\ nEdit < MaxEdit
    /\ nEdit' = nEdit + 1 /\ specOk' = FALSE /\ checked' = FALSE
    /\ Hold
    /\ UNCHANGED <<approved, env, revOk, revAt, pinned, halted, work, envs,
                   nApprove, nStop, nHalt, nPush, nAdvance, nClose, nRed, nRevoke,
                   mrec, breach, passed, unread>>

Stop ==
    /\ HumanTurn /\ approved /\ nStop < MaxStop
    /\ nStop' = nStop + 1 /\ approved' = FALSE
    /\ Hold
    /\ UNCHANGED <<specOk, env, revOk, revAt, pinned, halted, work, envs,
                   nApprove, nEdit, nHalt, nPush, nAdvance, nClose, nRed, nRevoke,
                   mrec, breach, checked, passed, unread>>

\* The owner halts the whole factory. Work in flight may finish; nothing new
\* that spends CI or changes the repository starts until Resume.
Halt ==
    /\ ~halted /\ nHalt < MaxHalt
    /\ nHalt' = nHalt + 1 /\ halted' = TRUE
    /\ UNCHANGED <<phase, job, jobFresh, approved, specOk, env, revOk, revAt,
                   pinned, slot, work, envs, nApprove, nEdit, nStop, nPush,
                   nAdvance, nClose, nRed, nRevoke, mrec, breach, checked, passed, unread>>

Resume ==
    /\ halted /\ halted' = FALSE
    /\ UNCHANGED <<phase, job, jobFresh, approved, specOk, env, revOk, revAt,
                   pinned, slot, work, envs, cnt, mrec, breach, checked, passed, unread>>

\* The code owner approves the PR's current diff on GitHub.
OwnerApprove ==
    /\ ownerLane /\ pr = "open" /\ ~ownerOk /\ phase # "merged"
    /\ ownerOk' = TRUE
    /\ UNCHANGED <<phase, job, jobFresh, approved, specOk, pr, ci, ciRetried,
                   upToDate, ownerLane, revOk, revAt, pinned, slot, halted,
                   work, envs, cnt, mrec, breach, checked, passed, unread>>

\* The owner withdraws that approval on GitHub. Like every human input, it
\* is applied between merge calls: GitHub itself settles a race with one.
OwnerRevoke ==
    /\ ownerLane /\ pr = "open" /\ ownerOk /\ HumanTurn
    /\ nRevoke < MaxRevoke /\ nRevoke' = nRevoke + 1
    /\ ownerOk' = FALSE
    /\ UNCHANGED <<phase, job, jobFresh, approved, specOk, pr, ci, ciRetried,
                   upToDate, ownerLane, revOk, revAt, pinned, slot, halted,
                   work, envs, nApprove, nEdit, nStop, nHalt, nPush, nAdvance,
                   nClose, nRed, mrec, breach, checked, passed, unread>>

(* ------------------- job outcomes, as the runner observes them ---------- *)

\* The runner pushed one commit, compare-and-swap on the head the job started from.
BuildPush ==
    /\ job = "build" /\ jobFresh /\ pr # "closed"
    /\ pr' = "open" /\ NewHead
    /\ upToDate' \in BOOLEAN /\ ownerLane' \in BOOLEAN
    /\ ownerOk' = FALSE /\ revOk' = FALSE /\ pinned' = FALSE
    /\ EndJob("ci")
    /\ UNCHANGED <<approved, specOk, revAt, halted, work, envs, cnt, mrec,
                   breach, checked, passed, unread>>

\* The session ended with nothing to push.
BuildNoChange ==
    /\ job = "build" /\ pr # "closed"
    /\ IF pr = "open"
       THEN EndJob("ci") /\ UNCHANGED work  \* the current head stays the candidate
       ELSE Rework
    /\ UNCHANGED <<approved, specOk, env, revOk, revAt, pinned, halted, envs,
                   cnt, mrec, breach, checked, passed, unread>>

\* The session failed: time limit, crash, or output the runner rejects.
BuildFail ==
    /\ job = "build" /\ pr # "closed"
    /\ Rework
    /\ UNCHANGED <<approved, specOk, env, revOk, revAt, pinned, halted, envs,
                   cnt, mrec, breach, checked, passed, unread>>

\* The lease ended without a result: clone, sandbox or network failure, a
\* dead runner, or the push lost its compare-and-swap.
BuildEnvFail ==
    /\ job = "build" /\ pr # "closed"
    /\ EnvRetry("build")
    /\ UNCHANGED <<approved, specOk, env, revOk, revAt, pinned, halted, work,
                   cnt, mrec, breach, checked, passed, unread>>

\* GitHub refused the push because it changes a file under .github/workflows/
\* and the builder App lacks the workflows permission: hand the ticket to the
\* owner immediately without spending environment retries.
BuildWorkflow ==
    /\ job = "build" /\ pr # "closed"
    /\ EndJob("parked")
    /\ UNCHANGED <<approved, specOk, env, revOk, revAt, pinned, halted, work,
                   envs, cnt, mrec, breach, checked, passed, unread>>

\* The runner found the model token in what the build produced: park the
\* ticket for the owner without reworking.
BuildLeak ==
    /\ job = "build" /\ pr # "closed"
    /\ EndJob("parked")
    /\ UNCHANGED <<approved, specOk, env, revOk, revAt, pinned, halted, work,
                   envs, cnt, mrec, breach, checked, passed, unread>>

\* A verdict counts only for the diff the review job started on.
ReviewApprove ==
    /\ job = "review" /\ pr = "open"
    /\ IF jobFresh
       THEN EndJob("queued") /\ revOk' = TRUE /\ revAt' = nApprove
       ELSE EndJob("ci") /\ UNCHANGED <<revOk, revAt>>
    /\ UNCHANGED <<approved, specOk, env, pinned, halted, work, envs, cnt, mrec,
                   breach, checked, passed, unread>>

ReviewChanges ==
    /\ job = "review" /\ pr = "open"
    /\ IF jobFresh THEN Rework ELSE EndJob("ci") /\ UNCHANGED work
    /\ UNCHANGED <<approved, specOk, env, revOk, revAt, pinned, halted, envs,
                   cnt, mrec, breach, checked, passed, unread>>

\* The review produced no verdict: a dead runner, or a failed session.
ReviewEnvFail ==
    /\ job = "review" /\ pr = "open"
    /\ EnvRetry("review")
    /\ UNCHANGED <<approved, specOk, env, revOk, revAt, pinned, halted, work,
                   cnt, mrec, breach, checked, passed, unread>>

\* The runner found the model token in what the review produced: park the
\* ticket for the owner without retrying.
ReviewLeak ==
    /\ job = "review" /\ pr = "open"
    /\ EndJob("parked")
    /\ UNCHANGED <<approved, specOk, env, revOk, revAt, pinned, halted, work,
                   envs, cnt, mrec, breach, checked, passed, unread>>

\* CI finishes on the current head. It may be flaky: any result can come.
\* "error" is a run that never judged the code: timed out, cancelled, no runner.
CIDone ==
    /\ ci = "pending"
    /\ ci' \in {"pass", "fail", "error"}
    /\ UNCHANGED <<phase, job, jobFresh, approved, specOk, pr, ciRetried,
                   upToDate, ownerLane, ownerOk, revOk, revAt, pinned, slot,
                   halted, work, envs, cnt, mrec, breach, checked, passed, unread>>

(* ------------------------- the factory's steps -------------------------- *)

\* CI passed: review it, or go on towards the merge.
CiPass ==
    /\ phase = "ci" /\ pr = "open" /\ ci = "pass"
    /\ \/ ~revOk /\ StartJob("review")
       \/ revOk /\ slot /\ Go("merge", TRUE)   \* our own branch update passed
       \/ revOk /\ ~slot /\ Go("queued", FALSE)
    /\ UNCHANGED <<approved, specOk, env, revOk, revAt, pinned, halted, work,
                   envs, cnt, mrec, breach, checked, passed, unread>>

\* The first failure on a head is free: run CI once more on the same head.
CiRetry ==
    /\ phase = "ci" /\ pr = "open" /\ ci = "fail" /\ ~ciRetried /\ ~halted
    /\ ci' = "pending" /\ ciRetried' = TRUE
    /\ UNCHANGED <<phase, job, jobFresh, approved, specOk, pr, upToDate,
                   ownerLane, ownerOk, revOk, revAt, pinned, slot, halted, work,
                   envs, cnt, mrec, breach, checked, passed, unread>>

\* It failed twice and main is green: the change is at fault.
CiBlame ==
    /\ phase = "ci" /\ pr = "open" /\ ci = "fail" /\ ciRetried
    /\ Rework
    /\ UNCHANGED <<approved, specOk, env, revOk, revAt, pinned, halted, envs,
                   cnt, mrec, breach, checked, passed, unread>>

\* A failure arrived while main itself is red: the ticket is not charged. The
\* result is thrown away and the factory halts until the owner resumes it.
Baseline ==
    /\ phase = "ci" /\ pr = "open" /\ ci = "fail"
    /\ nRed < MaxRed /\ nRed' = nRed + 1
    /\ halted' = TRUE /\ ci' = "none" /\ ciRetried' = FALSE
    /\ UNCHANGED <<phase, job, jobFresh, approved, specOk, pr, upToDate,
                   ownerLane, ownerOk, revOk, revAt, pinned, slot, work, envs,
                   nApprove, nEdit, nStop, nHalt, nPush, nAdvance, nClose, nRevoke,
                   mrec, breach, checked, passed, unread>>

\* CI itself broke: run it again on the environment budget, or park. A head
\* behind main gets no rerun: UpdateBranch brings main in, on the same budget.
CiEnv ==
    /\ phase = "ci" /\ pr = "open" /\ ci = "error"
    /\ IF envs < MaxEnv
       THEN /\ upToDate /\ ~halted /\ envs' = envs + 1 /\ ci' = "pending"
            /\ UNCHANGED <<phase, job, jobFresh, slot>>
       ELSE EndJob("parked") /\ UNCHANGED <<envs, ci>>
    /\ UNCHANGED <<approved, specOk, pr, ciRetried, upToDate, ownerLane, ownerOk,
                   revOk, revAt, pinned, halted, work, cnt, mrec, breach, checked, passed, unread>>

\* A result was thrown away (Baseline): ask for CI again when up to date.
\* If main moved, UpdateBranch brings main in instead.
CiAgain ==
    /\ phase = "ci" /\ pr = "open" /\ ci = "none" /\ upToDate /\ ~halted
    /\ ci' = "pending"
    /\ UNCHANGED <<phase, job, jobFresh, approved, specOk, pr, ciRetried,
                   upToDate, ownerLane, ownerOk, revOk, revAt, pinned, slot,
                   halted, work, envs, cnt, mrec, breach, checked, passed, unread>>

\* The head moved while waiting: give up the place and wait for CI on it.
Unqueue ==
    /\ phase \in {"queued", "owner", "merge"} /\ pr = "open" /\ ci # "pass"
    /\ Go("ci", FALSE)
    /\ UNCHANGED <<approved, specOk, env, revOk, revAt, pinned, halted, work,
                   envs, cnt, mrec, breach, checked, passed, unread>>

\* Defensive: the review no longer covers the diff.
NeedReview ==
    /\ phase \in {"queued", "merge"} /\ pr = "open" /\ ci = "pass" /\ ~revOk
    /\ StartJob("review")
    /\ UNCHANGED <<approved, specOk, env, revOk, revAt, pinned, halted, work,
                   envs, cnt, mrec, breach, checked, passed, unread>>

\* The owner's approval is missing: wait for the owner, outside the queue.
ToOwner ==
    /\ phase \in {"queued", "merge"} /\ pr = "open" /\ ci = "pass" /\ revOk
    /\ ~OwnerDone
    /\ Go("owner", FALSE)
    /\ UNCHANGED <<approved, specOk, env, revOk, revAt, pinned, halted, work,
                   envs, cnt, mrec, breach, checked, passed, unread>>

FromOwner ==
    /\ phase = "owner" /\ pr = "open" /\ ci = "pass" /\ OwnerDone
    /\ Go("queued", FALSE)
    /\ UNCHANGED <<approved, specOk, env, revOk, revAt, pinned, halted, work,
                   envs, cnt, mrec, breach, checked, passed, unread>>

\* The merge slot is free and this ticket is first in line. When that happens
\* is up to the other tickets; Queue.tla shows it always does (NoStarve).
SlotGrant ==
    /\ phase = "queued" /\ pr = "open" /\ ci = "pass" /\ revOk /\ OwnerDone
    /\ ~halted
    /\ Go("merge", TRUE)
    /\ UNCHANGED <<approved, specOk, env, revOk, revAt, pinned, halted, work,
                   envs, cnt, mrec, breach, checked, passed, unread>>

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
    /\ UNCHANGED <<approved, specOk, pr, ownerLane, revOk, revAt, halted, cnt,
                   mrec, checked, passed, unread>>

\* GitHub fails to update the branch for a reason the factory does not model.
\* That is an environment failure: try again on that budget, then park.
UpdateError ==
    /\ NeedsUpdate
    /\ HaltGates => ~halted
    /\ breach' = (breach \/ halted)
    /\ IF envs < MaxEnv
       THEN envs' = envs + 1 /\ UNCHANGED <<phase, job, jobFresh, slot>>
       ELSE Go("parked", FALSE) /\ UNCHANGED envs
    /\ UNCHANGED <<approved, specOk, env, revOk, revAt, pinned, halted, work,
                   cnt, mrec, checked, passed, unread>>

\* The merge call names the head SHA. Note what is NOT checked here: the
\* approval. Edits and stops cancel work instead (Hold), and the invariants
\* below show that suffices.
RequestMerge ==
    /\ phase = "merge" /\ pr = "open" /\ ci = "pass" /\ revOk /\ upToDate
    /\ OwnerDone
    /\ HaltGates => ~halted
    /\ pinned' = TRUE /\ breach' = (breach \/ halted)
    /\ Go("merging", TRUE)
    /\ UNCHANGED <<approved, specOk, env, revOk, revAt, halted, work, envs, cnt,
                   mrec, checked, passed, unread>>

PrClosed ==
    /\ phase \in {"build", "ci", "review", "owner", "queued", "merge"}
    /\ pr = "closed"
    /\ EndJob("parked")
    /\ UNCHANGED <<approved, specOk, env, revOk, revAt, pinned, halted, work,
                   envs, cnt, mrec, breach, checked, passed, unread>>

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
                reviewed |-> (revOk /\ revAt = nApprove),
                owner |-> OwnerDone,
                approved |-> Current]
    /\ UNCHANGED <<approved, specOk, env, revOk, revAt, halted, work, envs, cnt,
                   breach, checked, passed, unread>>

\* GitHub refuses because the PR is no longer what the call was decided for.
MergeRefused ==
    /\ phase = "merging" /\ ~MergeAllowed
    /\ pinned' = FALSE
    /\ IF pr = "open" THEN Go("merge", TRUE) ELSE Go("parked", FALSE)
    /\ UNCHANGED <<approved, specOk, env, revOk, revAt, halted, work, envs, cnt,
                   mrec, breach, checked, passed, unread>>

\* GitHub refuses, or fails, for a reason the factory does not model. That is
\* an environment failure: try again on that budget, then park.
MergeError ==
    /\ phase = "merging" /\ MergeAllowed
    /\ pinned' = FALSE
    /\ IF envs < MaxEnv
       THEN envs' = envs + 1 /\ Go("merge", TRUE)
       ELSE Go("parked", FALSE) /\ UNCHANGED envs
    /\ UNCHANGED <<approved, specOk, env, revOk, revAt, halted, work, cnt, mrec,
                   breach, checked, passed, unread>>

(* ------------------------------ others ---------------------------------- *)

\* Anyone but the factory pushes to the PR branch (a person, or a zombie job).
OtherPush ==
    /\ pr = "open" /\ phase # "merged" /\ nPush < MaxPush
    /\ nPush' = nPush + 1
    /\ NewHead /\ upToDate' \in BOOLEAN /\ ownerLane' \in BOOLEAN
    /\ ownerOk' = FALSE /\ revOk' = FALSE /\ pinned' = FALSE /\ jobFresh' = FALSE
    /\ UNCHANGED <<phase, job, approved, specOk, pr, revAt, slot, halted, work,
                   envs, nApprove, nEdit, nStop, nHalt, nAdvance, nClose, nRed,
                   nRevoke, mrec, breach, checked, passed, unread>>

MainAdvances ==
    /\ phase # "merged" /\ nAdvance < MaxAdvance
    /\ nAdvance' = nAdvance + 1 /\ upToDate' = FALSE
    /\ UNCHANGED <<phase, job, jobFresh, approved, specOk, pr, ci, ciRetried,
                   ownerLane, ownerOk, revOk, revAt, pinned, slot, halted, work,
                   envs, nApprove, nEdit, nStop, nHalt, nPush, nClose, nRed,
                   nRevoke, mrec, breach, checked, passed, unread>>

OtherClose ==
    /\ pr = "open" /\ phase # "merged" /\ nClose < MaxClose
    /\ nClose' = nClose + 1 /\ pr' = "closed"
    /\ UNCHANGED <<phase, job, jobFresh, approved, specOk, ci, ciRetried,
                   upToDate, ownerLane, ownerOk, revOk, revAt, pinned, slot,
                   halted, work, envs, nApprove, nEdit, nStop, nHalt, nPush,
                   nAdvance, nRed, nRevoke, mrec, breach, checked, passed, unread>>

\* CODEOWNERS on main changes so an open PR enters or leaves the owner lane
\* without its head moving. Applied between merge calls, like OwnerRevoke:
\* GitHub's code-owner rule settles a race with an in-flight merge.
OwnerLaneChange ==
    /\ pr = "open" /\ HumanTurn /\ nPush < MaxPush
    /\ nPush' = nPush + 1
    /\ ownerLane' = ~ownerLane /\ ownerOk' = FALSE
    /\ UNCHANGED <<phase, job, jobFresh, approved, specOk, pr, ci, ciRetried,
                   upToDate, revOk, revAt, pinned, slot, halted, work, envs,
                   nApprove, nEdit, nStop, nHalt, nAdvance, nClose, nRed,
                   nRevoke, mrec, breach, checked, passed, unread>>

\* Done, or waiting on a human: stuttering here is not a deadlock.
Wait == (phase \in Rest \/ halted) /\ UNCHANGED vars

(* ------------------------------ spec ------------------------------------ *)

BuildEnds  == BuildPush \/ BuildNoChange \/ BuildFail \/ BuildEnvFail \/ BuildWorkflow \/ BuildLeak
ReviewEnds == ReviewApprove \/ ReviewChanges \/ ReviewEnvFail \/ ReviewLeak
Factory    == CiPass \/ CiRetry \/ CiBlame \/ Baseline \/ CiEnv \/ CiAgain
              \/ Unqueue \/ NeedReview \/ ToOwner \/ FromOwner \/ SlotGrant
              \/ UpdateBranch \/ UpdateError \/ RequestMerge \/ PrClosed
Answer     == MergeOk \/ MergeRefused \/ MergeError

Next ==
    \/ Approve \/ ChecksPass \/ MachineApprove \/ Edit \/ Stop \/ Halt \/ Resume \/ OwnerApprove \/ OwnerRevoke
    \/ BuildEnds \/ ReviewEnds \/ CIDone
    \/ Factory \/ Answer
    \/ OtherPush \/ MainAdvances \/ OtherClose \/ OwnerLaneChange
    \/ Wait

\* Jobs, CI, GitHub and the factory always answer eventually. Humans and
\* other people never have to act.
Spec == /\ Init /\ [][Next]_vars
        /\ WF_vars(BuildEnds) /\ WF_vars(ReviewEnds) /\ WF_vars(CIDone)
        /\ WF_vars(Factory) /\ WF_vars(Answer)

\* Negative control: without fairness on Factory, approved work never settles.
SpecNoFactory == /\ Init /\ [][Next]_vars
                 /\ WF_vars(BuildEnds) /\ WF_vars(ReviewEnds) /\ WF_vars(CIDone)
                 /\ WF_vars(Answer)

(* --------------------------- properties --------------------------------- *)

MainGreen     == mrec.set => mrec.tested    \* the merged tree passed CI
ReviewedMerge == mrec.set => mrec.reviewed  \* reviewed, under this approval
OwnerMerge    == mrec.set => mrec.owner     \* the owner's paths need the owner
ApprovedMerge == mrec.set => mrec.approved  \* the approval was current
WorkNeedsApproval == phase \in Busy \cup {"owner"} => Current
OneJob == /\ (job = "build") <=> (phase = "build")
          /\ (job = "review") <=> (phase = "review")
MergeRecorded == (phase = "merged") <=> mrec.set
\* The slot is held exactly while deciding or merging, or while CI runs on
\* the factory's own branch update.
SlotShape == /\ phase \in {"merge", "merging"} => slot
             /\ slot => phase \in {"merge", "ci", "merging"}
MachineReadsChecks == ~unread  \* the machine approves only what the checkers passed
NoHaltBreach == ~breach  \* no merge call or branch update starts while halted

\* Every run ends at rest, or halted by a human: no livelock, no deadlock.
Settles == <>[](phase \in Rest \/ halted)
MergedStays == [][phase = "merged" => phase' = "merged"]_vars
\* Only SlotGrant can give a ticket the merge slot.
SlotFromGrant == [][(~slot /\ slot') => (phase = "queued" /\ phase' = "merge")]_vars

\* Reachability: TLC must find a state violating this (an owner-lane merge).
NeverOwnerMerge == ~(mrec.set /\ ownerLane)
=============================================================================
