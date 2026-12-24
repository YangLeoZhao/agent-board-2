------------------------------ MODULE Doctor2 -------------------------------
(***************************************************************************)
(* The doctor's door in two steps: Propose creates an unapproved fix, K    *)
(* checkers may each veto it, and only then does the machine approve it.   *)
(* A systemic fault pauses the machine; a breaker or the owner closes the  *)
(* door. The doctor and the checkers are not trusted: their choices are    *)
(* nondeterministic. The door is code. Doctor.tla is the one-step version. *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
    Tickets,
    K,            \* checkers per proposal
    KBreak,       \* parked doctor fixes in a row that close the door
    Cap,          \* proposals per day
    \* The rest are safeguards; each negative control removes one.
    Need,         \* passes the machine asks for: K
    OwnerOnly,    \* no fix for a doctor's ticket
    OneFix,       \* no second proposal for the same park
    Repropose,    \* (off) a dropped proposal does not use up its park
    RetryOnce,    \* one machine retry per owner approval
    CapGuard,     \* the door counts
    PinApprove,   \* a proposal is approved only for the park it was made for
    PinAct,       \* a merged fix acts only on the park it was made for
    NeedCurrent,  \* no fix for a parked ticket whose text or approval changed
    ObeyBreaker, ObeyKill, ObeySystemic,
    Days,         \* the cap resets, and finished ticket ids are used again
    None

VARIABLES
    phase, origin, parent, after,  \* as in Doctor.tla
    current,  \* the owner has not edited or stopped it since it was approved
    fixes,    \* proposals and fixes made for the current park
    passes,   \* checkers that passed the proposal; each answers at most once
    failed,   \* a checker failed it or never answered, or the owner edited it
    retries,  \* machine retries since the owner's last approval (stops at 2)
    by,       \* ghost: who approved the work now running
    chain,    \* ghost: machine builds since the owner's last approval (stops at 4)
    used,     \* proposals made today
    builds,   \* ghost: machine builds today
    systemic, \* factory halted, main red, or builds failing everywhere
    door,     \* "open", "breaker" (closed by the breaker) or "killed" (by the owner)
    streak,   \* doctor fixes parked in a row
    stale,    \* ghost: a fix was approved for, or acted on, another park
    bad       \* ghost: what forbade a machine start that happened all the same
tick == <<origin, parent, after>>
glob == <<systemic, door, streak>>
vars == <<phase, tick, current, fixes, passes, failed, retries, by, chain, used,
          builds, glob, stale, bad>>

\* "landed", "superseded": as in Doctor.tla. "dropped": the proposal is dead.
Phases == {"none", "proposed", "working", "parked", "landed", "merged",
           "archived", "superseded", "dropped"}
Unfinished == {"proposed", "working", "landed", "parked"}
Min(a, b) == IF a < b THEN a ELSE b
Kids(p) == {c \in Tickets : parent[c] = p}
Doctors == {t \in Tickets : origin[t] = "doctor"}
F(v) == [t \in Tickets |-> v]

TypeOK ==
    /\ phase \in [Tickets -> Phases]
    /\ origin \in [Tickets -> {"none", "owner", "doctor"}]
    /\ parent \in [Tickets -> Tickets \cup {None}]
    /\ after \in [Tickets -> {"none", "retry", "supersede"}]
    /\ current \in [Tickets -> BOOLEAN] /\ fixes \in [Tickets -> SUBSET Tickets]
    /\ passes \in [Tickets -> 0..K] /\ failed \in [Tickets -> BOOLEAN]
    /\ retries \in [Tickets -> 0..2] /\ chain \in [Tickets -> 0..4]
    /\ by \in [Tickets -> {"none", "owner", "door", "retry"}]
    /\ used \in Nat /\ builds \in Nat /\ systemic \in BOOLEAN
    /\ door \in {"open", "breaker", "killed"} /\ streak \in 0..KBreak
    /\ stale \in BOOLEAN /\ bad \subseteq {"breaker", "killed", "systemic"}

Init ==
    /\ phase = F("none") /\ origin = F("none") /\ parent = F(None) /\ after = F("none")
    /\ current = F(FALSE) /\ fixes = F({}) /\ passes = F(0) /\ failed = F(FALSE)
    /\ retries = F(0) /\ by = F("none") /\ chain = F(0) /\ used = 0 /\ builds = 0
    /\ systemic = FALSE /\ door = "open" /\ streak = 0 /\ stale = FALSE /\ bad = {}

(* ------------------------------ the owner ------------------------------- *)

OwnerCreate(t) ==
    /\ phase[t] = "none"
    /\ phase' = [phase EXCEPT ![t] = "working"]
    /\ origin' = [origin EXCEPT ![t] = "owner"] /\ by' = [by EXCEPT ![t] = "owner"]
    /\ current' = [current EXCEPT ![t] = TRUE]
    /\ UNCHANGED <<parent, after, fixes, passes, failed, retries, chain, used,
                   builds, glob, stale, bad>>

\* Every owner action on a parked ticket ends that park: a proposal or fix made
\* for it no longer belongs to anything.
OwnerApprove(t) ==
    /\ phase[t] = "parked"
    /\ phase' = [phase EXCEPT ![t] = "working"] /\ by' = [by EXCEPT ![t] = "owner"]
    /\ current' = [current EXCEPT ![t] = TRUE] /\ fixes' = [fixes EXCEPT ![t] = {}]
    /\ retries' = [retries EXCEPT ![t] = 0] /\ chain' = [chain EXCEPT ![t] = 0]
    /\ UNCHANGED <<tick, passes, failed, used, builds, glob, stale, bad>>

OwnerArchive(t) ==
    /\ phase[t] = "parked"
    /\ phase' = [phase EXCEPT ![t] = "archived"] /\ fixes' = [fixes EXCEPT ![t] = {}]
    /\ UNCHANGED <<tick, current, passes, failed, retries, by, chain, used, builds,
                   glob, stale, bad>>

\* An edit or a stop: it stays parked (Ticket.tla) but needs the owner again.
\* Editing a proposal voids it: the checkers read other words.
OwnerEdit(t) ==
    /\ \/ /\ phase[t] = "parked" /\ current[t]
          /\ current' = [current EXCEPT ![t] = FALSE]
          /\ fixes' = [fixes EXCEPT ![t] = {}] /\ UNCHANGED failed
       \/ /\ phase[t] = "proposed" /\ ~failed[t]
          /\ failed' = [failed EXCEPT ![t] = TRUE] /\ UNCHANGED <<current, fixes>>
    /\ UNCHANGED <<phase, tick, passes, retries, by, chain, used, builds, glob,
                   stale, bad>>

Close  == /\ door # "killed" /\ door' = "killed"
          /\ UNCHANGED <<phase, tick, current, fixes, passes, failed, retries, by,
                         chain, used, builds, systemic, streak, stale, bad>>
Reopen == /\ door # "open" /\ door' = "open" /\ streak' = 0
          /\ UNCHANGED <<phase, tick, current, fixes, passes, failed, retries, by,
                         chain, used, builds, systemic, stale, bad>>

(* --------------------------- the environment ---------------------------- *)

\* Only a park of work the door approved counts against the doctor, once per
\* fix: if the owner approves that fix again, its next park is not counted.
Park(t) ==
    /\ phase[t] = "working"
    /\ phase' = [phase EXCEPT ![t] = "parked"] /\ by' = [by EXCEPT ![t] = "none"]
    /\ streak' = IF by[t] = "door" THEN Min(streak + 1, KBreak) ELSE streak
    /\ door' = IF streak' = KBreak /\ by[t] = "door" /\ door = "open"
               THEN "breaker" ELSE door
    /\ UNCHANGED <<tick, current, fixes, passes, failed, retries, chain, used,
                   builds, systemic, stale, bad>>

\* A merged fix clears the count, but never opens a closed door.
Merge(t) ==
    /\ phase[t] = "working"
    /\ phase' = [phase EXCEPT ![t] = IF origin[t] = "doctor" THEN "landed" ELSE "merged"]
    /\ by' = [by EXCEPT ![t] = "none"]
    /\ streak' = IF origin[t] = "doctor" THEN 0 ELSE streak
    /\ UNCHANGED <<tick, current, fixes, passes, failed, retries, chain, used,
                   builds, systemic, door, stale, bad>>

Systemic == /\ systemic' = ~systemic
            /\ UNCHANGED <<phase, tick, current, fixes, passes, failed, retries, by,
                           chain, used, builds, door, streak, stale, bad>>

\* As in Doctor.tla. It may come at any moment, which allows every order of
\* proposals a sliding window allows, and more.
Forgotten(c) ==
    /\ origin[c] = "doctor" /\ phase[c] \in {"merged", "archived", "dropped"}
    /\ c \notin fixes[parent[c]] /\ by[parent[c]] # "retry"
    /\ phase[parent[c]] # "superseded"
Wipe(f, v) == [c \in Tickets |-> IF Forgotten(c) THEN v ELSE f[c]]
NewDay ==
    /\ Days /\ used' = 0 /\ builds' = 0
    /\ phase' = Wipe(phase, "none") /\ origin' = Wipe(origin, "none")
    /\ parent' = Wipe(parent, None) /\ after' = Wipe(after, "none")
    /\ current' = Wipe(current, FALSE) /\ passes' = Wipe(passes, 0)
    /\ failed' = Wipe(failed, FALSE)
    /\ retries' = Wipe(retries, 0) /\ chain' = Wipe(chain, 0)
    /\ UNCHANGED <<fixes, by, glob, stale, bad>>

(* ----------------------------- the checkers ----------------------------- *)

Waiting(c) == phase[c] = "proposed" /\ ~failed[c] /\ passes[c] < K

CheckPass(c) ==
    /\ Waiting(c) /\ passes' = [passes EXCEPT ![c] = @ + 1]
    /\ UNCHANGED <<phase, tick, current, fixes, failed, retries, by, chain, used,
                   builds, glob, stale, bad>>

\* A fail, or no answer within the time limit.
CheckFail(c) ==
    /\ Waiting(c) /\ failed' = [failed EXCEPT ![c] = TRUE]
    /\ UNCHANGED <<phase, tick, current, fixes, passes, retries, by, chain, used,
                   builds, glob, stale, bad>>

(* ----------------------------- the machine ------------------------------ *)

\* Whether the machine may start anything now.
MayStart == /\ ObeyBreaker => door # "breaker"
            /\ ObeyKill => door # "killed"
            /\ ObeySystemic => ~systemic
Forbidden == (IF door = "open" THEN {} ELSE {door})
             \cup (IF systemic THEN {"systemic"} ELSE {})

\* The door's rules about p, the closed and systemic cases aside.
MayFix(p) ==
    /\ phase[p] = "parked"
    /\ NeedCurrent => current[p]
    /\ OwnerOnly => origin[p] = "owner"
    /\ OneFix => \A k \in fixes[p] : Repropose /\ phase[k] = "dropped"
    /\ CapGuard => used < Cap
    /\ \A k \in Kids(p) : phase[k] \notin Unfinished

\* c exists, unapproved. Nothing is built.
Propose(p, c, a) ==
    /\ MayStart /\ MayFix(p) /\ phase[c] = "none"
    /\ phase' = [phase EXCEPT ![c] = "proposed"]
    /\ origin' = [origin EXCEPT ![c] = "doctor"]
    /\ parent' = [parent EXCEPT ![c] = p] /\ after' = [after EXCEPT ![c] = a]
    /\ fixes' = [fixes EXCEPT ![p] = @ \cup {c}]
    /\ used' = used + 1 /\ bad' = bad \cup Forbidden
    /\ UNCHANGED <<current, passes, failed, retries, by, chain, builds, glob, stale>>

ApproveFix(c) ==
    LET p == parent[c] IN
    /\ MayStart /\ phase[c] = "proposed" /\ ~failed[c] /\ passes[c] >= Need
    /\ PinApprove => c \in fixes[p]
    /\ phase' = [phase EXCEPT ![c] = "working"] /\ by' = [by EXCEPT ![c] = "door"]
    /\ current' = [current EXCEPT ![c] = TRUE]
    /\ chain' = [chain EXCEPT ![p] = Min(@ + 1, 4)] /\ builds' = builds + 1
    /\ stale' = (stale \/ c \notin fixes[p]) /\ bad' = bad \cup Forbidden
    /\ UNCHANGED <<tick, fixes, passes, failed, retries, used, glob>>

\* Vetoed, made for a park that is over, or caught by a closed door. If the
\* park is not over, c stays in fixes: the park has had its one proposal.
Drop(c) ==
    /\ phase[c] = "proposed"
    /\ failed[c] \/ c \notin fixes[parent[c]] \/ door # "open"
    /\ phase' = [phase EXCEPT ![c] = "dropped"]
    /\ passes' = [passes EXCEPT ![c] = 0] /\ failed' = [failed EXCEPT ![c] = FALSE]
    /\ UNCHANGED <<tick, current, fixes, retries, by, chain, used, builds, glob,
                   stale, bad>>

Acts(c) ==
    LET p == parent[c] IN
    /\ phase[p] = "parked"
    /\ PinAct => c \in fixes[p]
    /\ (after[c] = "retry" /\ RetryOnce) => retries[p] = 0

\* Once, after a fix merges. While the machine may not start anything the step
\* is delayed, not lost; if the owner acts on p meanwhile, it does nothing.
\* A retry leaves "current" alone: it never renews the owner's approval.
AfterFix(c) ==
    LET p == parent[c] IN
    /\ MayStart /\ phase[c] = "landed"
    /\ IF ~Acts(c)
       THEN /\ phase' = [phase EXCEPT ![c] = "merged"]
            /\ UNCHANGED <<fixes, retries, by, chain, builds, stale, bad>>
       ELSE /\ stale' = (stale \/ c \notin fixes[p]) /\ bad' = bad \cup Forbidden
            /\ fixes' = [fixes EXCEPT ![p] = {}]
            /\ IF after[c] = "retry"
               THEN /\ phase' = [phase EXCEPT ![c] = "merged", ![p] = "working"]
                    /\ by' = [by EXCEPT ![p] = "retry"]
                    /\ retries' = [retries EXCEPT ![p] = Min(@ + 1, 2)]
                    /\ chain' = [chain EXCEPT ![p] = Min(@ + 1, 4)]
                    /\ builds' = builds + 1
               ELSE /\ phase' = [phase EXCEPT ![c] = "merged", ![p] = "superseded"]
                    /\ UNCHANGED <<by, retries, chain, builds>>
    /\ UNCHANGED <<tick, current, passes, failed, used, glob>>

(* ------------------------------- spec ----------------------------------- *)

Owner   == \/ \E t \in Tickets : OwnerCreate(t) \/ OwnerApprove(t)
                                 \/ OwnerArchive(t) \/ OwnerEdit(t)
           \/ Close \/ Reopen
Settle  == \E t \in Tickets : Park(t) \/ Merge(t)
Checks  == \E c \in Tickets : CheckPass(c) \/ CheckFail(c)
Machine == \/ \E p, c \in Tickets, a \in {"retry", "supersede"} : Propose(p, c, a)
           \/ \E c \in Tickets : ApproveFix(c) \/ Drop(c) \/ AfterFix(c)
Next    == Owner \/ Settle \/ Systemic \/ NewDay \/ Checks \/ Machine

SafeSpec   == Init /\ [][Next]_vars
\* Strong fairness on the machine: a systemic fault may come and go for ever,
\* and a step that is due must be taken in some gap.
Spec       == SafeSpec /\ WF_vars(Settle) /\ WF_vars(Checks) /\ SF_vars(Machine)
SpecWeak   == SafeSpec /\ WF_vars(Settle) /\ WF_vars(Checks) /\ WF_vars(Machine)
SpecNoTimeout == SafeSpec /\ WF_vars(Settle) /\ SF_vars(Machine)

(* ----------------------------- invariants ------------------------------- *)

NoFixOfFix == \A c \in Doctors : parent[c] # None /\ origin[parent[c]] # "doctor"
CapHolds == used <= Cap /\ (~Days => Cardinality(Doctors) <= Cap)
OneFixPerPark == \A p \in Tickets :
    /\ Cardinality(fixes[p]) <= 1
    /\ Cardinality({c \in Kids(p) : phase[c] \in {"proposed", "working"}}) <= 1
MachineRetryOnce == \A t \in Tickets : retries[t] <= 1
\* "Approved by the door": all K passed, for the park it answers (~stale),
\* with the door open and nothing systemic at that moment (bad = {}).
WorkIsApproved == \A t \in Tickets : phase[t] = "working" =>
    /\ current[t]
    /\ \/ by[t] = "owner"
       \/ /\ by[t] = "door" /\ origin[t] = "doctor" /\ retries[t] = 0
          /\ parent[t] # None /\ origin[parent[t]] = "owner"
          /\ passes[t] = K /\ ~failed[t] /\ ~stale /\ bad = {}
       \/ /\ by[t] = "retry" /\ origin[t] = "owner" /\ retries[t] = 1
          /\ ~stale /\ bad = {}
          /\ \E c \in Kids(t) : phase[c] = "merged" /\ after[c] = "retry"
BoundedMachineWork == builds <= 2 * Cap
NoStaleAct == ~stale
PerApproval == \A t \in Tickets : chain[t] <= 3
FailedFixStops == \A c \in Doctors :
    /\ phase[c] = "parked" => ~MayFix(c) /\ ~MayFix(parent[c])
    /\ phase[c] = "dropped" /\ c \in fixes[parent[c]] => ~MayFix(parent[c])
NoApprovalWithoutChecks == \A c \in Doctors : phase[c] = "working" => passes[c] = K
BreakerHolds == "breaker" \notin bad
ClosedMeansClosed == "killed" \notin bad
SystemicHolds == "systemic" \notin bad
\* Reaching KBreak closes the door in the same step.
BreakerTrips == streak = KBreak => door # "open"

\* Where a parked or superseded ticket can be. In all but the first, tell a person.
FixIn(t, S)   == phase[t] = "parked" /\ \E c \in fixes[t] : phase[c] \in S
Moving(t)     == FixIn(t, {"working"}) \/ (FixIn(t, {"proposed", "landed"}) /\ door = "open" /\ ~systemic)
Held(t)       == FixIn(t, {"proposed", "landed"}) /\ (door # "open" \/ systemic)
Unfixed(t)    == phase[t] = "parked" /\ fixes[t] = {}
Vetoed(t)     == FixIn(t, {"dropped"})
FixFailed(t)  == FixIn(t, {"parked", "archived"})
RetrySpent(t) == FixIn(t, {"merged"})
Replaced(t)   == phase[t] = "superseded" /\ \E c \in Kids(t) : phase[c] = "merged"
NoSilentLoss == \A t \in Tickets : phase[t] \in {"parked", "superseded"} =>
    Moving(t) \/ Held(t) \/ Unfixed(t) \/ Vetoed(t) \/ FixFailed(t) \/ RetrySpent(t) \/ Replaced(t)

(* ------------------------- temporal properties -------------------------- *)

CheckersOnlyVeto == [][Checks => UNCHANGED <<phase, tick, current, fixes, retries,
                                             by, chain, used, builds, glob>>]_vars
OwnerActsForever == []<><<Owner>>_vars
MachineStops == OwnerActsForever \/ <>[][~(Machine \/ Checks)]_vars   \* no fairness
Quiesces     == OwnerActsForever \/ <>[](~ENABLED (Machine \/ Checks))
Rests        == OwnerActsForever \/ <>[](\A t \in Tickets :
    /\ phase[t] # "working"
    /\ phase[t] = "proposed" => systemic
    /\ phase[t] = "landed" => systemic \/ door # "open")

\* Reachability: TLC must find states violating these.
NeverTripped == ~(door = "breaker" /\ used < Cap /\ \E p \in Tickets : MayFix(p))
NeverHeldRetry == ~\E c \in Tickets : phase[c] = "landed" /\ Acts(c) /\ systemic
NeverVetoed == \A t \in Tickets : ~Vetoed(t)
NeverThree == \A t \in Tickets : chain[t] < 3

Symm == Permutations(Tickets)
=============================================================================
