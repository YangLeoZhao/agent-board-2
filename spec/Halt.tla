-------------------------------- MODULE Halt --------------------------------
(***************************************************************************)
(* Who ends a halt. Ticket.tla has only that the factory is halted, and   *)
(* its Resume is every end of a halt; this module says which ends there   *)
(* are. A halt because main is red ends by itself once the factory reads  *)
(* main green on the newest commit it has seen; no other halt ends by     *)
(* itself, and the owner's Halt during a red-main halt makes it the       *)
(* owner's. The owner's resume unless main is red hands the owner's halt  *)
(* to a red main, which then ends it by itself. A rollout halts as the    *)
(* owner and resumes unless main is red at its last step, but only while  *)
(* the owner has pressed no Halt since: the code cannot tell its halt     *)
(* from the owner's, so the log must.                                     *)
(*                                                                         *)
(* The world is main on GitHub and what the factory has seen of it; the   *)
(* read is what it last read of main's checks, and whether it has read    *)
(* main red and not green since; the history is what the owner and the    *)
(* factory did, which only the properties look at.                        *)
(***************************************************************************)

VARIABLES
    gh,      \* main's checks on GitHub, on its newest commit: pending, pass, fail
    seen,    \* the newest commit the factory has seen is main's newest
    base,    \* the factory's last verdict on main: unknown, pass, fail
    at,      \* that verdict was read on the newest commit the factory has seen
    red,     \* main was read red, and not green since: a new commit does not clear it
    reason,  \* why the factory is halted: none, owner, baseline, invariant
    asked,   \* the owner has pressed Halt since the owner's last Resume: the log's
    by       \* history: who ended the last halt: none, owner, factory, rollout

world == <<gh, seen>>
read  == <<base, at, red>>
hist  == <<asked, by>>
vars  == <<gh, seen, base, at, red, reason, asked, by>>

TypeOK ==
    /\ gh \in {"pending", "pass", "fail"}
    /\ seen \in BOOLEAN
    /\ base \in {"unknown", "pass", "fail"}
    /\ at \in BOOLEAN
    /\ red \in BOOLEAN
    /\ reason \in {"none", "owner", "baseline", "invariant"}
    /\ asked \in BOOLEAN
    /\ by \in {"none", "owner", "factory", "rollout"}

Init ==
    /\ gh = "pending" /\ seen = FALSE
    /\ base = "unknown" /\ at = FALSE /\ red = FALSE
    /\ reason = "none"
    /\ asked = FALSE /\ by = "none"

\* Main read green: the last verdict passed and was read on the newest commit seen.
Green == base = "pass" /\ at
\* The factory may end the halt: main is red no longer.
MayGo == reason = "baseline" /\ Green
\* For a control: any halt ends on green.
AnyHalt == reason # "none" /\ Green
\* For a control: green on an older commit will do.
AnyGreen == reason = "baseline" /\ base = "pass"

\* The owner's Halt during a red-main halt takes it over.
Takes == TRUE
\* For a control: it leaves the halt as it is.
Leaves == FALSE

\* A commit seen and not read makes the last verdict older.
StillAt  == FALSE
KeepsAt  == at                                \* for a control: the verdict stays on it
\* A red reading halts a factory that runs, also one the owner resumed while main was red.
RedStops == reason = "none"
FirstRed == reason = "none" /\ base # "fail"  \* for a control: only the first red reading

\* The owner's resume unless main is red keeps a factory whose main is red halted.
Heeds    == red
Heedless == FALSE                             \* for a control: it starts the factory regardless
\* It resumes only the owner's halt.
OwnersOnly == reason = "owner"
AnyReason  == reason # "none"                 \* for a control: any halt

\* A rollout's resume ends its halt only while the owner has pressed no Halt since.
Alone    == ~asked
NotAlone == TRUE                              \* for a control: whatever the owner pressed

(* ------------------------------ the world ------------------------------- *)

\* A new commit lands on main: its checks are pending and the factory has not seen it.
Move ==
    /\ gh' = "pending" /\ seen' = FALSE
    /\ UNCHANGED <<read, reason, hist>>

\* Main's checks on its newest commit finish, or change.
Check ==
    /\ gh' \in {"pass", "fail"} \ {gh}
    /\ UNCHANGED <<seen, read, reason, hist>>

(* ------------------------------ the owner ------------------------------- *)

\* The owner presses Halt: the factory halts, or a red-main halt becomes the owner's. Over the
\* owner's halt, a rollout's too, it is logged and changes nothing in the factory.
Press ==
    /\ reason \in {"none", "baseline", "owner"}
    /\ asked' = TRUE
    /\ reason' = IF reason = "none" \/ Takes THEN "owner" ELSE reason
    /\ UNCHANGED <<world, read, by>>

\* The owner resumes: any halt ends.
Resume ==
    /\ reason # "none"
    /\ reason' = "none" /\ asked' = FALSE /\ by' = "owner"
    /\ UNCHANGED <<world, read>>

\* The owner resumes unless main is red: main not red, the owner's halt ends; main red, it
\* becomes a halt because main is red, which the factory ends by itself once main is green.
ResumeUnlessRed ==
    /\ OwnersOnly
    /\ asked' = FALSE
    /\ IF Heeds THEN reason' = "baseline" /\ by' = by
                ELSE reason' = "none" /\ by' = "owner"
    /\ UNCHANGED <<world, read>>

(* ----------------------------- a rollout -------------------------------- *)

\* A rollout halts as the owner: the factory halts, or a red-main halt becomes the owner's. The
\* owner pressed nothing.
RolloutHalt ==
    /\ reason \in {"none", "baseline"}
    /\ reason' = IF reason = "none" \/ Takes THEN "owner" ELSE reason
    /\ UNCHANGED <<world, read, hist>>

\* At its last step a rollout resumes unless main is red, the owner's halt only, and only while
\* the owner has pressed no Halt since.
RolloutEnds ==
    /\ OwnersOnly
    /\ Alone
    /\ IF Heeds THEN reason' = "baseline" /\ by' = by
                ELSE reason' = "none" /\ by' = "rollout"
    /\ UNCHANGED <<world, read, asked>>

(* ----------------------------- the factory ------------------------------ *)

\* The factory reads main's checks on its newest commit, and halts if main is red. Pending
\* leaves red as it was.
Read ==
    /\ seen' = TRUE /\ at' = TRUE
    /\ base' = (IF gh = "pending" THEN "unknown" ELSE gh)
    /\ red' = (IF gh = "pending" THEN red ELSE gh = "fail")
    /\ reason' = (IF gh = "fail" /\ RedStops THEN "baseline" ELSE reason)
    /\ UNCHANGED <<gh, hist>>

\* A pull request's reading: it shows main's newest commit and not its checks.
See ==
    /\ ~seen
    /\ seen' = TRUE /\ at' = StillAt
    /\ UNCHANGED <<gh, base, red, reason, hist>>

\* Ticket.tla's Baseline: a failure while main is read red halts the factory.
Blame ==
    /\ reason = "none" /\ base = "fail" /\ at
    /\ reason' = "baseline"
    /\ UNCHANGED <<world, read, hist>>

\* A broken invariant halts the factory, whatever halted it before.
Trip ==
    /\ reason # "invariant"
    /\ reason' = "invariant"
    /\ UNCHANGED <<world, read, hist>>

\* The factory ends a red-main halt by itself once main reads green.
Go ==
    /\ MayGo
    /\ reason' = "none" /\ by' = "factory"
    /\ UNCHANGED <<world, read, asked>>

Others == Move \/ Check \/ Press \/ Resume \/ ResumeUnlessRed \/ RolloutHalt \/ RolloutEnds \/ Read \/ See \/ Blame \/ Trip
Next == Others \/ Go

\* The factory reads main and ends the halt it may end. The world and the owner need not act.
Spec == Init /\ [][Next]_vars /\ WF_vars(Read) /\ WF_vars(Go)
\* Negative control: the factory never ends a halt.
SpecStays == Init /\ [][Others]_vars /\ WF_vars(Read)
\* Negative control: the factory need not read main.
SpecBlind == Init /\ [][Next]_vars /\ WF_vars(Go)

(* --------------------------- properties --------------------------------- *)

\* A red-main halt with main green ends, unless main or the halt changes first.
GreenEnds == (reason = "baseline" /\ gh = "pass") ~> (reason # "baseline" \/ gh # "pass")

\* The owner's halt and an invariant's end only by the owner.
OnlyOwner == [][(reason # "none" /\ (asked \/ reason = "invariant") /\ reason' = "none") => by' = "owner"]_vars

\* The factory ends a halt only on main read green on the newest commit seen.
OnGreen == [][(reason # "none" /\ reason' = "none" /\ by' = "factory") => (base = "pass" /\ at)]_vars

\* When the factory first sees main's newest commit, a verdict said to be on it is that
\* commit's own. It names no action, so it holds for any that sees a commit.
SeenIsRead == [][(~seen /\ seen' /\ at') => base' = (IF gh = "pending" THEN "unknown" ELSE gh)]_vars

\* No reading of a red main leaves the factory running. Said with ENABLED, for the second
\* red reading of one commit after the owner's resume: if it did not halt, it would change
\* nothing, and a property of steps does not see a step that changes nothing.
RedHalts == gh = "fail" => ~ENABLED (Read /\ reason' = "none")

\* The owner's resume unless main is red, and a rollout's, never start a factory whose main is
\* red. Said with ENABLED, as RedHalts is.
RedKept == red => ~ENABLED ((ResumeUnlessRed \/ RolloutEnds) /\ reason' = "none")

\* An invariant's halt never becomes one that ends by itself.
InvariantStays == [][reason = "invariant" => reason' # "baseline"]_vars
=============================================================================
