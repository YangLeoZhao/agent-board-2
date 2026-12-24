------------------------------- MODULE Doctor -------------------------------
(***************************************************************************)
(* The doctor's door: when a ticket parks, a fix ticket may be created AND *)
(* approved with no person. The doctor is not trusted: which park it fixes *)
(* and what it asks for afterwards are nondeterministic. The door is code. *)
(* Ticket.tla's phases are abstracted to working, parked and finished.     *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
    Tickets,
    Cap,          \* doctor tickets per day
    Blocks,       \* the door refuses while p has a fix in one of these phases
    Pinned,       \* a landed fix acts only on the park it was created for
    OwnerOnly,    \* the door refuses to fix a doctor's ticket
    OneFix,       \* the door refuses a second fix for the same park
    RetryOnce,    \* the machine retry is recorded, and only the owner clears it
    CapGuard,     \* the door counts
    Days,         \* the cap resets, and finished ticket ids are used again
    None
ASSUME /\ Cap \in Nat /\ Blocks \subseteq {"working", "landed", "parked"}
       /\ {Pinned, OwnerOnly, OneFix, RetryOnce, CapGuard, Days} \subseteq BOOLEAN

VARIABLES
    phase,    \* see Phases
    origin,   \* who created it: "none", "owner" or "doctor"
    parent,   \* the ticket it fixes, or None
    after,    \* what its merge does to the parent: "none", "retry", "supersede"
    fixes,    \* the fixes created for the current park ("fixed": not empty)
    retries,  \* machine retries since the owner's last approval (stops at 2)
    by,       \* ghost: who approved the work now running
    chain,    \* ghost: machine builds since the owner's last approval (stops at 4)
    used,     \* doctor tickets created today
    builds,   \* ghost: machine builds today, doctor tickets and retries
    stale     \* ghost: a fix acted on a park it was not created for
vars == <<phase, origin, parent, after, fixes, retries, by, chain, used, builds,
          stale>>

\* "landed": a doctor ticket merged, and its step on the parent is still due.
\* "superseded": archived by the machine; "archived": by the owner.
Phases == {"none", "working", "parked", "landed", "merged", "archived", "superseded"}
Min(a, b) == IF a < b THEN a ELSE b
Kids(p) == {c \in Tickets : parent[c] = p}
Doctors == {t \in Tickets : origin[t] = "doctor"}

TypeOK ==
    /\ phase \in [Tickets -> Phases]
    /\ origin \in [Tickets -> {"none", "owner", "doctor"}]
    /\ parent \in [Tickets -> Tickets \cup {None}]
    /\ after \in [Tickets -> {"none", "retry", "supersede"}]
    /\ fixes \in [Tickets -> SUBSET Tickets]
    /\ retries \in [Tickets -> 0..2] /\ chain \in [Tickets -> 0..4]
    /\ by \in [Tickets -> {"none", "owner", "door", "retry"}]
    /\ used \in 0..Cardinality(Tickets) /\ builds \in Nat /\ stale \in BOOLEAN

Init ==
    /\ phase = [t \in Tickets |-> "none"] /\ origin = [t \in Tickets |-> "none"]
    /\ parent = [t \in Tickets |-> None] /\ after = [t \in Tickets |-> "none"]
    /\ fixes = [t \in Tickets |-> {}] /\ retries = [t \in Tickets |-> 0]
    /\ by = [t \in Tickets |-> "none"] /\ chain = [t \in Tickets |-> 0]
    /\ used = 0 /\ builds = 0 /\ stale = FALSE

(* ------------------------------ the owner ------------------------------- *)

OwnerCreate(t) ==
    /\ phase[t] = "none"
    /\ phase' = [phase EXCEPT ![t] = "working"]
    /\ origin' = [origin EXCEPT ![t] = "owner"]
    /\ by' = [by EXCEPT ![t] = "owner"]
    /\ UNCHANGED <<parent, after, fixes, retries, chain, used, builds, stale>>

OwnerApprove(t) ==
    /\ phase[t] = "parked"
    /\ phase' = [phase EXCEPT ![t] = "working"]
    /\ by' = [by EXCEPT ![t] = "owner"]
    /\ fixes' = [fixes EXCEPT ![t] = {}]
    /\ retries' = [retries EXCEPT ![t] = 0] /\ chain' = [chain EXCEPT ![t] = 0]
    /\ UNCHANGED <<origin, parent, after, used, builds, stale>>

OwnerArchive(t) ==
    /\ phase[t] = "parked"
    /\ phase' = [phase EXCEPT ![t] = "archived"]
    /\ fixes' = [fixes EXCEPT ![t] = {}]
    /\ UNCHANGED <<origin, parent, after, retries, by, chain, used, builds, stale>>

(* --------------------------- the environment ---------------------------- *)

Park(t) ==
    /\ phase[t] = "working"
    /\ phase' = [phase EXCEPT ![t] = "parked"] /\ by' = [by EXCEPT ![t] = "none"]
    /\ UNCHANGED <<origin, parent, after, fixes, retries, chain, used, builds, stale>>

Merge(t) ==
    /\ phase[t] = "working"
    /\ phase' = [phase EXCEPT ![t] = IF origin[t] = "doctor" THEN "landed" ELSE "merged"]
    /\ by' = [by EXCEPT ![t] = "none"]
    /\ UNCHANGED <<origin, parent, after, fixes, retries, chain, used, builds, stale>>

\* Midnight. Finished doctor tickets nothing refers to give their ids back, so
\* that running out of ids cannot be what stops the machine.
Forgotten(c) ==
    /\ origin[c] = "doctor" /\ phase[c] \in {"merged", "archived"}
    /\ c \notin fixes[parent[c]] /\ by[parent[c]] # "retry"
    /\ phase[parent[c]] # "superseded"
NewDay ==
    /\ Days /\ used' = 0 /\ builds' = 0
    /\ phase' = [c \in Tickets |-> IF Forgotten(c) THEN "none" ELSE phase[c]]
    /\ origin' = [c \in Tickets |-> IF Forgotten(c) THEN "none" ELSE origin[c]]
    /\ parent' = [c \in Tickets |-> IF Forgotten(c) THEN None ELSE parent[c]]
    /\ after' = [c \in Tickets |-> IF Forgotten(c) THEN "none" ELSE after[c]]
    /\ retries' = [c \in Tickets |-> IF Forgotten(c) THEN 0 ELSE retries[c]]
    /\ chain' = [c \in Tickets |-> IF Forgotten(c) THEN 0 ELSE chain[c]]
    /\ UNCHANGED <<fixes, by, stale>>

(* ----------------------------- the machine ------------------------------ *)

DoorOpen(p) ==
    /\ phase[p] = "parked"
    /\ OwnerOnly => origin[p] = "owner"
    /\ OneFix => fixes[p] = {}
    /\ CapGuard => used < Cap
    /\ \A k \in Kids(p) : phase[k] \notin Blocks

\* Create c and approve it, in one step.
DoctorFix(p, c, a) ==
    /\ DoorOpen(p) /\ phase[c] = "none"
    /\ phase' = [phase EXCEPT ![c] = "working"]
    /\ origin' = [origin EXCEPT ![c] = "doctor"]
    /\ parent' = [parent EXCEPT ![c] = p]
    /\ after' = [after EXCEPT ![c] = a]
    /\ by' = [by EXCEPT ![c] = "door"]
    /\ fixes' = [fixes EXCEPT ![p] = @ \cup {c}]
    /\ chain' = [chain EXCEPT ![p] = Min(@ + 1, 4)]
    /\ used' = used + 1 /\ builds' = builds + 1
    /\ UNCHANGED <<retries, stale>>

\* The parent still waits for this fix, and may have what the fix asks for.
Acts(c) ==
    LET p == parent[c] IN
    /\ phase[p] = "parked"
    /\ Pinned => c \in fixes[p]
    /\ (after[c] = "retry" /\ RetryOnce) => retries[p] = 0

\* The one step after a fix merges. If it may not act, the parent stays as it is.
AfterFix(c) ==
    LET p == parent[c] IN
    /\ phase[c] = "landed"
    /\ IF ~Acts(c)
       THEN /\ phase' = [phase EXCEPT ![c] = "merged"]
            /\ UNCHANGED <<fixes, retries, by, chain, builds, stale>>
       ELSE /\ stale' = (stale \/ c \notin fixes[p])
            /\ fixes' = [fixes EXCEPT ![p] = {}]
            /\ IF after[c] = "retry"
               THEN /\ phase' = [phase EXCEPT ![c] = "merged", ![p] = "working"]
                    /\ by' = [by EXCEPT ![p] = "retry"]
                    /\ retries' = [retries EXCEPT ![p] = Min(@ + 1, 2)]
                    /\ chain' = [chain EXCEPT ![p] = Min(@ + 1, 4)]
                    /\ builds' = builds + 1
               ELSE /\ phase' = [phase EXCEPT ![c] = "merged", ![p] = "superseded"]
                    /\ UNCHANGED <<by, retries, chain, builds>>
    /\ UNCHANGED <<origin, parent, after, used>>

(* ------------------------------- spec ----------------------------------- *)

Owner   == \E t \in Tickets : OwnerCreate(t) \/ OwnerApprove(t) \/ OwnerArchive(t)
Settle  == \E t \in Tickets : Park(t) \/ Merge(t)
Machine == \/ \E p, c \in Tickets, a \in {"retry", "supersede"} : DoctorFix(p, c, a)
           \/ \E c \in Tickets : AfterFix(c)
\* Nothing running and nothing due: stuttering here is not a deadlock.
Wait    == (\A t \in Tickets : phase[t] \notin {"working", "landed"}) /\ UNCHANGED vars
Next    == Owner \/ Settle \/ NewDay \/ Machine \/ Wait

SafeSpec      == Init /\ [][Next]_vars      \* no fairness at all
Spec          == SafeSpec /\ WF_vars(Settle) /\ WF_vars(Machine)
SpecNoMachine == SafeSpec /\ WF_vars(Settle)
SpecNoSettle  == SafeSpec /\ WF_vars(Machine)

(* ----------------------------- invariants ------------------------------- *)

NoFixOfFix == \A c \in Doctors : parent[c] # None /\ origin[parent[c]] # "doctor"
CapHolds == used <= Cap /\ (~Days => Cardinality(Doctors) <= Cap)
OneFixPerPark == \A p \in Tickets :
    /\ Cardinality(fixes[p]) <= 1
    /\ Cardinality({c \in Kids(p) : phase[c] = "working"}) <= 1
MachineRetryOnce == \A t \in Tickets : retries[t] <= 1
\* The door approves two things: the first build of a ticket it created for an
\* owner's ticket, and one retry of an owner's ticket whose fix has merged.
WorkIsApproved == \A t \in Tickets : phase[t] = "working" =>
    \/ by[t] = "owner"
    \/ /\ by[t] = "door" /\ origin[t] = "doctor" /\ retries[t] = 0
       /\ parent[t] # None /\ origin[parent[t]] = "owner"
    \/ /\ by[t] = "retry" /\ origin[t] = "owner" /\ retries[t] = 1
       /\ \E c \in Kids(t) : phase[c] = "merged" /\ after[c] = "retry"
BoundedMachineWork == builds <= 2 * Cap
NoStaleAct == ~stale
\* Whatever the cap: two fixes and one retry per owner approval of a ticket.
PerApproval == \A t \in Tickets : chain[t] <= 3
\* A parked fix opens no door, for itself or for its parent. (Ids left or not.)
FailedFixStops == \A c \in Doctors : phase[c] = "parked" =>
    ~DoorOpen(c) /\ ~DoorOpen(parent[c])

\* The states in which the machine has nothing in progress for a ticket.
Unfixed(t)     == phase[t] = "parked" /\ fixes[t] = {}   \* includes doctor tickets
FixFailed(t)   == phase[t] = "parked" /\ \E c \in fixes[t] : phase[c] \in {"parked", "archived"}
RetrySpent(t)  == phase[t] = "parked" /\ \E c \in fixes[t] : phase[c] = "merged"
Replaced(t)    == phase[t] = "superseded" /\ \E c \in Kids(t) : phase[c] = "merged"
TellPerson(t)  == Unfixed(t) \/ FixFailed(t) \/ RetrySpent(t) \/ Replaced(t)
Healing(t)     == phase[t] = "parked" /\ \E c \in fixes[t] : phase[c] \in {"working", "landed"}
NoSilentLoss == \A t \in Tickets :
    phase[t] \in {"parked", "superseded"} => TellPerson(t) \/ Healing(t)

(* ----------------------------- liveness --------------------------------- *)

OwnerActsForever == []<><<Owner>>_vars
MachineStops == OwnerActsForever \/ <>[][~Machine]_vars          \* no fairness
Quiesces     == OwnerActsForever \/ <>[](~ENABLED Machine)       \* WF(Machine)
Rests        == OwnerActsForever \/                              \* and WF(Settle)
                <>[](\A t \in Tickets : phase[t] \notin {"working", "landed"})

\* Reachability: TLC must find states violating these.
NeverRetrySpent == \A t \in Tickets : ~RetrySpent(t)
NeverReplaced   == \A t \in Tickets : ~Replaced(t)
NeverThree      == \A t \in Tickets : chain[t] < 3

Symm == Permutations(Tickets)
=============================================================================
