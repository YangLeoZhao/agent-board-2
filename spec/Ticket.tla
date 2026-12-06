------------------------------- MODULE Ticket -------------------------------
(***************************************************************************)
(* One ticket's core loop: approve -> build -> CI -> review -> merge.      *)
(*                                                                         *)
(* The factory is one single-writer actor. Everything around it is        *)
(* nondeterministic: job outcomes, CI, GitHub, other people pushing,      *)
(* closing and merging, and humans approving, editing and stopping.       *)
(* Versions of the spec and of the PR are abstracted to freshness flags:  *)
(* the only question ever asked of a version is "is it the current one?". *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
    MaxWork,     \* rework cycles the change may cause per approval
    MaxEnv,      \* environment failures per approval
    MaxApprove,  \* human approvals; each resets both budgets
    MaxEdit,     \* human edits of the spec
    MaxStop,     \* human stops
    MaxPush,     \* pushes to the PR branch by anyone but the factory
    MaxAdvance,  \* merges into main by anyone else
    MaxClose,    \* the PR closed by anyone else
    StrictBase,  \* GitHub refuses to merge a head that is behind main
    PinnedMerge  \* the merge call names the head SHA it was decided for
ASSUME /\ {MaxWork, MaxEnv, MaxApprove, MaxEdit, MaxStop, MaxPush, MaxAdvance,
           MaxClose} \subseteq Nat
       /\ {StrictBase, PinnedMerge} \subseteq BOOLEAN

VARIABLES
    phase,      \* the factory's phase for this ticket
    job,        \* the job in flight: "none", "build" or "review"
    jobFresh,   \* the PR head has not moved since the job started
    approved,   \* a human approved, and has not stopped it since
    specOk,     \* the approval covers the current spec text
    pr,         \* "none", "open" or "closed"
    ci,         \* CI on the current head: "none", "pending", "pass", "fail"
    upToDate,   \* the head contains the current main
    ownerLane,  \* the current diff touches the owner's paths (CODEOWNERS)
    ownerOk,    \* the owner approved the current diff on GitHub
    revOk,      \* the factory's review approved the current diff
    revAt,      \* ghost: the approval number under which that review ran
    pinned,     \* a merge call is out for exactly the current head
    work,       \* rework cycles used
    envs,       \* environment failures used
    nApprove, nEdit, nStop, nPush, nAdvance, nClose,  \* bounds on outside actions
    mrec        \* ghost: the facts at the moment of the merge

vars == <<phase, job, jobFresh, approved, specOk, pr, ci, upToDate, ownerLane,
          ownerOk, revOk, revAt, pinned, work, envs,
          nApprove, nEdit, nStop, nPush, nAdvance, nClose, mrec>>

Phases == {"idle", "build", "ci", "review", "merge", "owner", "merging",
           "merged", "hold", "parked"}
Busy == {"build", "ci", "review", "merge", "merging"}  \* the factory must move
Rest == {"idle", "hold", "parked", "owner", "merged"}  \* done, or a human's turn
Current == approved /\ specOk
NoRec == [set |-> FALSE, tested |-> FALSE, reviewed |-> FALSE,
          owner |-> FALSE, approved |-> FALSE]

TypeOK ==
    /\ phase \in Phases
    /\ job \in {"none", "build", "review"}
    /\ jobFresh \in BOOLEAN /\ approved \in BOOLEAN /\ specOk \in BOOLEAN
    /\ pr \in {"none", "open", "closed"}
    /\ ci \in {"none", "pending", "pass", "fail"}
    /\ upToDate \in BOOLEAN /\ ownerLane \in BOOLEAN /\ ownerOk \in BOOLEAN
    /\ revOk \in BOOLEAN /\ revAt \in 0..MaxApprove /\ pinned \in BOOLEAN
    /\ work \in 0..MaxWork /\ envs \in 0..MaxEnv
    /\ nApprove \in 0..MaxApprove /\ nEdit \in 0..MaxEdit
    /\ nStop \in 0..MaxStop /\ nPush \in 0..MaxPush
    /\ nAdvance \in 0..MaxAdvance /\ nClose \in 0..MaxClose
    /\ mrec \in [set: BOOLEAN, tested: BOOLEAN, reviewed: BOOLEAN,
                 owner: BOOLEAN, approved: BOOLEAN]

Init ==
    /\ phase = "idle" /\ job = "none" /\ jobFresh = FALSE
    /\ approved = FALSE /\ specOk = FALSE
    /\ pr = "none" /\ ci = "none" /\ upToDate = TRUE
    /\ ownerLane = FALSE /\ ownerOk = FALSE
    /\ revOk = FALSE /\ revAt = 0 /\ pinned = FALSE
    /\ work = 0 /\ envs = 0
    /\ nApprove = 0 /\ nEdit = 0 /\ nStop = 0
    /\ nPush = 0 /\ nAdvance = 0 /\ nClose = 0
    /\ mrec = NoRec

(* ---------------------------- helpers ---------------------------------- *)

StartJob(k) == phase' = k /\ job' = k /\ jobFresh' = TRUE

EndJob(p) == phase' = p /\ job' = "none" /\ jobFresh' = FALSE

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
       THEN /\ pr' = "none" /\ ci' = "none" /\ upToDate' = TRUE
            /\ ownerLane' = FALSE /\ ownerOk' = FALSE /\ pinned' = FALSE
       ELSE UNCHANGED <<pr, ci, upToDate, ownerLane, ownerOk, pinned>>
    /\ UNCHANGED <<nEdit, nStop, nPush, nAdvance, nClose, revAt, mrec>>

Edit ==
    /\ HumanTurn /\ nEdit < MaxEdit
    /\ nEdit' = nEdit + 1 /\ specOk' = FALSE
    /\ Hold
    /\ UNCHANGED <<approved, pr, ci, upToDate, ownerLane, ownerOk, revOk, revAt,
                   pinned, work, envs, nApprove, nStop, nPush, nAdvance, nClose,
                   mrec>>

Stop ==
    /\ HumanTurn /\ approved /\ nStop < MaxStop
    /\ nStop' = nStop + 1 /\ approved' = FALSE
    /\ Hold
    /\ UNCHANGED <<specOk, pr, ci, upToDate, ownerLane, ownerOk, revOk, revAt,
                   pinned, work, envs, nApprove, nEdit, nPush, nAdvance, nClose,
                   mrec>>

\* The code owner approves the PR's current diff on GitHub.
OwnerApprove ==
    /\ ownerLane /\ pr = "open" /\ ~ownerOk /\ phase # "merged"
    /\ ownerOk' = TRUE
    /\ UNCHANGED <<phase, job, jobFresh, approved, specOk, pr, ci, upToDate,
                   ownerLane, revOk, revAt, pinned, work, envs, nApprove, nEdit,
                   nStop, nPush, nAdvance, nClose, mrec>>

(* ------------------- job outcomes, as the runner observes them ---------- *)

\* The runner pushed one commit, compare-and-swap on the head the job started from.
BuildPush ==
    /\ job = "build" /\ jobFresh /\ pr # "closed"
    /\ pr' = "open" /\ ci' = "pending"
    /\ upToDate' \in BOOLEAN /\ ownerLane' \in BOOLEAN
    /\ ownerOk' = FALSE /\ revOk' = FALSE /\ pinned' = FALSE
    /\ EndJob("ci")
    /\ UNCHANGED <<approved, specOk, revAt, work, envs, nApprove, nEdit, nStop,
                   nPush, nAdvance, nClose, mrec>>

\* The session ended with nothing to push.
BuildNoChange ==
    /\ job = "build" /\ pr # "closed"
    /\ IF pr = "open"
       THEN EndJob("ci") /\ UNCHANGED work  \* the current head stays the candidate
       ELSE Rework
    /\ UNCHANGED <<approved, specOk, pr, ci, upToDate, ownerLane, ownerOk, revOk,
                   revAt, pinned, envs, nApprove, nEdit, nStop, nPush, nAdvance,
                   nClose, mrec>>

\* The session failed: time limit, crash, or output the runner rejects.
BuildFail ==
    /\ job = "build" /\ pr # "closed"
    /\ Rework
    /\ UNCHANGED <<approved, specOk, pr, ci, upToDate, ownerLane, ownerOk, revOk,
                   revAt, pinned, envs, nApprove, nEdit, nStop, nPush, nAdvance,
                   nClose, mrec>>

\* Clone, sandbox or network failure, or the push lost its compare-and-swap.
BuildEnvFail ==
    /\ job = "build" /\ pr # "closed"
    /\ EnvRetry("build")
    /\ UNCHANGED <<approved, specOk, pr, ci, upToDate, ownerLane, ownerOk, revOk,
                   revAt, pinned, work, nApprove, nEdit, nStop, nPush, nAdvance,
                   nClose, mrec>>

\* A verdict counts only for the diff the review job started on.
ReviewApprove ==
    /\ job = "review" /\ pr = "open"
    /\ IF jobFresh
       THEN EndJob("merge") /\ revOk' = TRUE /\ revAt' = nApprove
       ELSE EndJob("ci") /\ UNCHANGED <<revOk, revAt>>
    /\ UNCHANGED <<approved, specOk, pr, ci, upToDate, ownerLane, ownerOk, pinned,
                   work, envs, nApprove, nEdit, nStop, nPush, nAdvance, nClose,
                   mrec>>

ReviewChanges ==
    /\ job = "review" /\ pr = "open"
    /\ IF jobFresh THEN Rework ELSE EndJob("ci") /\ UNCHANGED work
    /\ UNCHANGED <<approved, specOk, pr, ci, upToDate, ownerLane, ownerOk, revOk,
                   revAt, pinned, envs, nApprove, nEdit, nStop, nPush, nAdvance,
                   nClose, mrec>>

ReviewEnvFail ==
    /\ job = "review" /\ pr = "open"
    /\ EnvRetry("review")
    /\ UNCHANGED <<approved, specOk, pr, ci, upToDate, ownerLane, ownerOk, revOk,
                   revAt, pinned, work, nApprove, nEdit, nStop, nPush, nAdvance,
                   nClose, mrec>>

\* CI finishes on the current head. It may be flaky: either result can come.
CIDone ==
    /\ ci = "pending"
    /\ ci' \in {"pass", "fail"}
    /\ UNCHANGED <<phase, job, jobFresh, approved, specOk, pr, upToDate,
                   ownerLane, ownerOk, revOk, revAt, pinned, work, envs,
                   nApprove, nEdit, nStop, nPush, nAdvance, nClose, mrec>>

(* ------------------------- the factory's steps -------------------------- *)

CiSeen ==
    /\ phase = "ci" /\ pr = "open" /\ ci \in {"pass", "fail"}
    /\ \/ ci = "fail" /\ Rework
       \/ ci = "pass" /\ revOk /\ phase' = "merge" /\ UNCHANGED <<job, jobFresh, work>>
       \/ ci = "pass" /\ ~revOk /\ StartJob("review") /\ UNCHANGED work
    /\ UNCHANGED <<approved, specOk, pr, ci, upToDate, ownerLane, ownerOk, revOk,
                   revAt, pinned, envs, nApprove, nEdit, nStop, nPush, nAdvance,
                   nClose, mrec>>

\* The head moved while waiting to merge: wait for CI on the new head.
MergeRecheck ==
    /\ phase \in {"merge", "owner"} /\ pr = "open" /\ ci # "pass"
    /\ phase' = "ci"
    /\ UNCHANGED <<job, jobFresh, approved, specOk, pr, ci, upToDate, ownerLane,
                   ownerOk, revOk, revAt, pinned, work, envs, nApprove, nEdit,
                   nStop, nPush, nAdvance, nClose, mrec>>

\* Defensive: the review no longer covers the diff.
MergeReview ==
    /\ phase = "merge" /\ pr = "open" /\ ci = "pass" /\ ~revOk
    /\ StartJob("review")
    /\ UNCHANGED <<approved, specOk, pr, ci, upToDate, ownerLane, ownerOk, revOk,
                   revAt, pinned, work, envs, nApprove, nEdit, nStop, nPush,
                   nAdvance, nClose, mrec>>

\* Bring main into the PR: a new head with the same own diff, so the review
\* stands, and CI runs again. GitHub may dismiss the owner's approval.
UpdateBranch ==
    /\ phase = "merge" /\ pr = "open" /\ ci = "pass" /\ revOk /\ ~upToDate
    /\ \/ /\ upToDate' = TRUE /\ ci' = "pending" /\ pinned' = FALSE
          /\ ownerOk' \in {ownerOk, FALSE}
          /\ phase' = "ci"
          /\ UNCHANGED <<job, jobFresh, work>>
       \/ /\ Rework  \* a conflict: a build resolves it
          /\ UNCHANGED <<upToDate, ci, pinned, ownerOk>>
    /\ UNCHANGED <<approved, specOk, pr, ownerLane, revOk, revAt, envs, nApprove,
                   nEdit, nStop, nPush, nAdvance, nClose, mrec>>

ToOwner ==
    /\ phase = "merge" /\ pr = "open" /\ ci = "pass" /\ revOk /\ upToDate
    /\ ownerLane /\ ~ownerOk
    /\ phase' = "owner"
    /\ UNCHANGED <<job, jobFresh, approved, specOk, pr, ci, upToDate, ownerLane,
                   ownerOk, revOk, revAt, pinned, work, envs, nApprove, nEdit,
                   nStop, nPush, nAdvance, nClose, mrec>>

FromOwner ==
    /\ phase = "owner" /\ pr = "open" /\ ci = "pass" /\ ownerOk
    /\ phase' = "merge"
    /\ UNCHANGED <<job, jobFresh, approved, specOk, pr, ci, upToDate, ownerLane,
                   ownerOk, revOk, revAt, pinned, work, envs, nApprove, nEdit,
                   nStop, nPush, nAdvance, nClose, mrec>>

\* The merge call names the head SHA. Note what is NOT checked here: the
\* approval. Edits and stops cancel work instead (Hold), and the invariants
\* below show that suffices.
RequestMerge ==
    /\ phase = "merge" /\ pr = "open" /\ ci = "pass" /\ revOk /\ upToDate
    /\ (~ownerLane \/ ownerOk)
    /\ pinned' = TRUE /\ phase' = "merging"
    /\ UNCHANGED <<job, jobFresh, approved, specOk, pr, ci, upToDate, ownerLane,
                   ownerOk, revOk, revAt, work, envs, nApprove, nEdit, nStop,
                   nPush, nAdvance, nClose, mrec>>

PrClosed ==
    /\ phase \in {"build", "ci", "review", "merge", "owner"} /\ pr = "closed"
    /\ EndJob("parked")
    /\ UNCHANGED <<approved, specOk, pr, ci, upToDate, ownerLane, ownerOk, revOk,
                   revAt, pinned, work, envs, nApprove, nEdit, nStop, nPush,
                   nAdvance, nClose, mrec>>

(* ------------------------- GitHub answers a merge ----------------------- *)

MergeAllowed ==
    /\ pr = "open"
    /\ PinnedMerge => pinned
    /\ StrictBase => upToDate

MergeOk ==
    /\ phase = "merging" /\ MergeAllowed
    /\ phase' = "merged" /\ pinned' = FALSE
    /\ mrec' = [set |-> TRUE,
                tested |-> (ci = "pass" /\ upToDate),
                reviewed |-> (revOk /\ revAt = nApprove),
                owner |-> (~ownerLane \/ ownerOk),
                approved |-> Current]
    /\ UNCHANGED <<job, jobFresh, approved, specOk, pr, ci, upToDate, ownerLane,
                   ownerOk, revOk, revAt, work, envs, nApprove, nEdit, nStop,
                   nPush, nAdvance, nClose>>

MergeRefused ==
    /\ phase = "merging" /\ ~MergeAllowed
    /\ pinned' = FALSE
    /\ phase' = IF pr = "open" THEN "merge" ELSE "parked"
    /\ UNCHANGED <<job, jobFresh, approved, specOk, pr, ci, upToDate, ownerLane,
                   ownerOk, revOk, revAt, work, envs, nApprove, nEdit, nStop,
                   nPush, nAdvance, nClose, mrec>>

(* ------------------------------ others ---------------------------------- *)

\* Anyone but the factory pushes to the PR branch (a person, or a zombie job).
OtherPush ==
    /\ pr = "open" /\ phase # "merged" /\ nPush < MaxPush
    /\ nPush' = nPush + 1
    /\ ci' = "pending" /\ upToDate' \in BOOLEAN /\ ownerLane' \in BOOLEAN
    /\ ownerOk' = FALSE /\ revOk' = FALSE /\ pinned' = FALSE /\ jobFresh' = FALSE
    /\ UNCHANGED <<phase, job, approved, specOk, pr, revAt, work, envs, nApprove,
                   nEdit, nStop, nAdvance, nClose, mrec>>

MainAdvances ==
    /\ phase # "merged" /\ nAdvance < MaxAdvance
    /\ nAdvance' = nAdvance + 1 /\ upToDate' = FALSE
    /\ UNCHANGED <<phase, job, jobFresh, approved, specOk, pr, ci, ownerLane,
                   ownerOk, revOk, revAt, pinned, work, envs, nApprove, nEdit,
                   nStop, nPush, nClose, mrec>>

OtherClose ==
    /\ pr = "open" /\ phase # "merged" /\ nClose < MaxClose
    /\ nClose' = nClose + 1 /\ pr' = "closed"
    /\ UNCHANGED <<phase, job, jobFresh, approved, specOk, ci, upToDate, ownerLane,
                   ownerOk, revOk, revAt, pinned, work, envs, nApprove, nEdit,
                   nStop, nPush, nAdvance, mrec>>

\* Done, or waiting on a human: stuttering here is not a deadlock.
Wait == phase \in Rest /\ UNCHANGED vars

(* ------------------------------ spec ------------------------------------ *)

BuildEnds  == BuildPush \/ BuildNoChange \/ BuildFail \/ BuildEnvFail
ReviewEnds == ReviewApprove \/ ReviewChanges \/ ReviewEnvFail
Factory    == CiSeen \/ MergeRecheck \/ MergeReview \/ UpdateBranch \/ ToOwner
              \/ FromOwner \/ RequestMerge \/ PrClosed
Answer     == MergeOk \/ MergeRefused

Next ==
    \/ Approve \/ Edit \/ Stop \/ OwnerApprove
    \/ BuildEnds \/ ReviewEnds \/ CIDone
    \/ Factory \/ Answer
    \/ OtherPush \/ MainAdvances \/ OtherClose
    \/ Wait

\* Jobs, CI, GitHub and the factory always answer eventually. Humans and
\* other people never have to act.
Spec == /\ Init /\ [][Next]_vars
        /\ WF_vars(BuildEnds) /\ WF_vars(ReviewEnds) /\ WF_vars(CIDone)
        /\ WF_vars(Factory) /\ WF_vars(Answer)

(* --------------------------- properties --------------------------------- *)

MainGreen     == mrec.set => mrec.tested    \* the merged tree passed CI
ReviewedMerge == mrec.set => mrec.reviewed  \* reviewed, under this approval
OwnerMerge    == mrec.set => mrec.owner     \* the owner's paths need the owner
ApprovedMerge == mrec.set => mrec.approved  \* the approval was current
WorkNeedsApproval == phase \in Busy \cup {"owner"} => Current
OneJob == /\ (job = "build") <=> (phase = "build")
          /\ (job = "review") <=> (phase = "review")
MergeRecorded == (phase = "merged") <=> mrec.set

Settles == <>[](phase \in Rest)                       \* no livelock, no deadlock
MergedStays == [][phase = "merged" => phase' = "merged"]_vars

\* Reachability: TLC must find a state violating this (an owner-lane merge).
NeverOwnerMerge == ~(mrec.set /\ ownerLane)
=============================================================================
