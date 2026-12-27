-------------------------------- MODULE Door --------------------------------
(***************************************************************************)
(* The doctor's door (#406). A doctor may propose a fix for a parked       *)
(* ticket; checkers answer; the machine, not the owner, approves the fix.  *)
(* After the fix merges, the parked ticket is built once more, or closed.  *)
(* The doctor and the checkers are not trusted: their choices are          *)
(* nondeterministic. The door is code, and the rules here are its rules.   *)
(*                                                                         *)
(* A proposal becomes a ticket only when it is approved, so its text       *)
(* cannot change after a checker has read it. Here a proposal and its      *)
(* ticket share one id. Ticket.tla has what happens inside a build.        *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
    Tickets,
    Req,          \* the factory's own review-capable runners: their passes count
    Opt,          \* outside checkers: only their "no" counts, inside the window
    Proposers,    \* who may propose; a member of Req or Opt may be one too
    Passes,       \* required passes, from different members of Req
    KBreak,       \* parked fixes in a row that close the door
    Cap,          \* proposals per day, at the start: the owner may set another
    Days,         \* the cap resets, and finished ticket ids are used again
    Disables,     \* the owner may disable a checker's key
    None,
    \* The rest are safeguards; each negative control removes one.
    Need,         \* the passes the machine asks for: Passes
    ReqOnly,      \* only passes from Req count
    OthersCheck,  \* whoever proposed never checks
    HeedVeto,     \* a proposal with a "no" is not approved
    Window,       \* approval waits until the window has closed
    EndClaim,     \* the owner's archiving of a ticket ends the claim of its fix
    PinApprove,   \* a proposal is approved only for the park it was made for
    PinAct,       \* a merged fix acts only on the park it was made for
    NeedHealable, \* no fix for a park that needs a person
    OwnerOnly,    \* no fix for a fix
    OnePerPark,   \* no second proposal for the same park
    RetryOnce,    \* one machine retry per owner approval
    CapGuard,     \* the door counts
    ObeyBreaker, ObeyKill, ObeySystemic

ASSUME None \notin Tickets \cup Proposers /\ Req \cap Opt = {}
ASSUME {Passes, Need, KBreak, Cap} \subseteq Nat

VARIABLES
    phase,    \* phase[t]: see Phases
    origin,   \* "owner", or "doctor" for a proposal and its fix
    parent,   \* the parked ticket a fix is for
    after,    \* what a merged fix does to its parent: "retry" or "supersede"
    healable, \* the owner's approval still holds, and the park needs no person
    fixes,    \* the proposal or fix made for the current park, if any
    proposer, \* who made a proposal that is still open
    passes,   \* the checkers that passed an open proposal; each answers once
    failed,   \* a checker said no, or the passes did not come in time
    ripe,     \* the window has closed: 15 minutes since it was proposed
    retries,  \* machine retries since the owner's last approval
    by,       \* who started the work now running
    chain,    \* ghost: machine builds since the owner's last approval (stops at 4)
    used,     \* proposals made today
    builds,   \* ghost: machine builds today
    systemic, \* factory halted, main red, or builds failing everywhere
    door,     \* "open", "breaker" (closed by the breaker) or "killed" (by the owner)
    streak,   \* fixes parked in a row
    off,      \* the checkers whose keys the owner has disabled
    cap,      \* proposals per day: the owner's number
    stale,    \* ghost: a fix was approved for, or acted on, another park
    bad       \* ghost: what forbade a machine step that happened all the same
tick == <<origin, parent, after>>
check == <<proposer, passes, failed, ripe>>
glob == <<systemic, door, streak, off, cap>>
ghost == <<stale, bad>>
vars == <<phase, tick, healable, fixes, check, retries, by, chain, used, builds,
          glob, ghost>>

\* "parked": at rest until a person or the door acts; a stopped or edited ticket
\*   too. "landed": a fix has merged, and its step on the parent is still due.
\* "superseded": closed by a merged fix. "dropped": the proposal is dead.
Phases == {"none", "proposed", "working", "parked", "landed", "merged",
           "archived", "superseded", "dropped"}
Unfinished == {"proposed", "working", "landed", "parked"}
Checkers == Req \cup Opt
Min(a, b) == IF a < b THEN a ELSE b
Kids(p) == {c \in Tickets : parent[c] = p}
Doctors == {t \in Tickets : origin[t] = "doctor"}
F(v) == [t \in Tickets |-> v]
\* The numbers the owner may set. A config may put SomeCaps in Caps' place.
Caps == {Cap}
SomeCaps == {1, 2}
MaxCap == CHOOSE m \in Caps : \A n \in Caps : n <= m

TypeOK ==
    /\ phase \in [Tickets -> Phases]
    /\ origin \in [Tickets -> {"none", "owner", "doctor"}]
    /\ parent \in [Tickets -> Tickets \cup {None}]
    /\ after \in [Tickets -> {"none", "retry", "supersede"}]
    /\ healable \in [Tickets -> BOOLEAN] /\ fixes \in [Tickets -> SUBSET Tickets]
    /\ proposer \in [Tickets -> Proposers \cup {None}]
    /\ passes \in [Tickets -> SUBSET Checkers]
    /\ failed \in [Tickets -> BOOLEAN] /\ ripe \in [Tickets -> BOOLEAN]
    /\ retries \in [Tickets -> 0..2] /\ chain \in [Tickets -> 0..4]
    /\ by \in [Tickets -> {"none", "owner", "door", "retry"}]
    /\ used \in Nat /\ builds \in Nat /\ systemic \in BOOLEAN
    /\ door \in {"open", "breaker", "killed"} /\ streak \in 0..KBreak
    /\ stale \in BOOLEAN /\ off \subseteq Checkers /\ cap \in Caps
    /\ bad \subseteq {"breaker", "killed", "systemic", "unchecked", "vetoed", "unripe", "cap"}

Init ==
    /\ phase = F("none") /\ origin = F("none") /\ parent = F(None) /\ after = F("none")
    /\ healable = F(FALSE) /\ fixes = F({}) /\ proposer = F(None) /\ passes = F({})
    /\ failed = F(FALSE) /\ ripe = F(FALSE) /\ retries = F(0) /\ by = F("none")
    /\ chain = F(0) /\ used = 0 /\ builds = 0 /\ systemic = FALSE /\ door = "open"
    /\ streak = 0 /\ off = {} /\ cap = Cap /\ stale = FALSE /\ bad = {}

(* ------------------------------ the owner ------------------------------- *)

\* A ticket of the owner's is first approved.
OwnerCreate(t) ==
    /\ phase[t] = "none"
    /\ phase' = [phase EXCEPT ![t] = "working"]
    /\ origin' = [origin EXCEPT ![t] = "owner"] /\ by' = [by EXCEPT ![t] = "owner"]
    /\ healable' = [healable EXCEPT ![t] = TRUE]
    /\ UNCHANGED <<parent, after, fixes, check, retries, chain, used, builds, glob, ghost>>

\* Every owner action on a parked ticket ends that park: a proposal or fix made
\* for it no longer belongs to anything.
OwnerApprove(t) ==
    /\ phase[t] = "parked"
    /\ phase' = [phase EXCEPT ![t] = "working"] /\ by' = [by EXCEPT ![t] = "owner"]
    /\ healable' = [healable EXCEPT ![t] = TRUE] /\ fixes' = [fixes EXCEPT ![t] = {}]
    /\ retries' = [retries EXCEPT ![t] = 0] /\ chain' = [chain EXCEPT ![t] = 0]
    /\ UNCHANGED <<tick, check, used, builds, glob, ghost>>

\* Final: the owner's approval of an archived fix is refused, or its parent could
\* get a second one beside it. Archiving a merged fix calls off its step on the
\* parent. A fix that waits for the code owner is still working: it is stopped
\* first (OwnerHold), so that no approval on GitHub can merge it afterwards.
OwnerArchive(t) ==
    /\ phase[t] \in {"parked", "landed"}
    /\ phase' = [phase EXCEPT ![t] = "archived"]
    /\ fixes' = IF EndClaim THEN [fixes EXCEPT ![t] = {}] ELSE fixes
    /\ UNCHANGED <<tick, healable, check, retries, by, chain, used, builds, glob, ghost>>

\* An edit or a stop while parked: still parked, but only the owner restarts it.
\* So too when anyone closes its pull request, or merges it by hand.
OwnerEdit(t) ==
    /\ phase[t] = "parked" /\ healable[t]
    /\ healable' = [healable EXCEPT ![t] = FALSE] /\ fixes' = [fixes EXCEPT ![t] = {}]
    /\ UNCHANGED <<phase, tick, check, retries, by, chain, used, builds, glob, ghost>>

\* An edit or a stop of running work. The fix did not fail: the breaker does
\* not count it. It is unfinished, so its parent gets no other fix.
OwnerHold(t) ==
    /\ phase[t] = "working"
    /\ phase' = [phase EXCEPT ![t] = "parked"] /\ by' = [by EXCEPT ![t] = "none"]
    /\ healable' = [healable EXCEPT ![t] = FALSE]
    /\ UNCHANGED <<tick, fixes, check, retries, chain, used, builds, glob, ghost>>

Close  == /\ door # "killed" /\ door' = "killed"
          /\ UNCHANGED <<phase, tick, healable, fixes, check, retries, by, chain,
                         used, builds, systemic, streak, off, cap, ghost>>
Reopen == /\ door # "open" /\ door' = "open" /\ streak' = 0
          /\ UNCHANGED <<phase, tick, healable, fixes, check, retries, by, chain,
                         used, builds, systemic, off, cap, ghost>>

\* The owner no longer trusts k: it answers and proposes no more, and a pass it has
\* given counts no more. Its "no" stands. For good: a key is never enabled again. A
\* new key is another checker, which has given no pass.
Disable(k) ==
    /\ Disables /\ k \notin off /\ off' = off \cup {k}
    /\ UNCHANGED <<phase, tick, healable, fixes, check, retries, by, chain,
                   used, builds, systemic, door, streak, cap, ghost>>

\* Nothing else changes: not the door, not the breaker, not an open proposal or a fix
\* under way. With more proposals than n, none is made until fewer are left.
SetCap(n) ==
    /\ n # cap /\ cap' = n
    /\ UNCHANGED <<phase, tick, healable, fixes, check, retries, by, chain,
                   used, builds, systemic, door, streak, off, ghost>>

\* Negative control, put in SetCap's place by Door.dropcap.cfg: a lower number drops
\* the open proposals above it.
DroppingSetCap(n) ==
    /\ n # cap /\ cap' = n
    /\ phase' = [c \in Tickets |-> IF phase[c] = "proposed" /\ used > n THEN "dropped" ELSE phase[c]]
    /\ UNCHANGED <<tick, healable, fixes, check, retries, by, chain,
                   used, builds, systemic, door, streak, off, ghost>>

(* --------------------------- the environment ---------------------------- *)

\* The ticket gives up. h: a spent budget, which a fix may heal, or a park that
\* needs a person (a leaked token, a closed PR, a refused workflow change).
\* Only a park of work the door approved counts against the doctor, once per
\* fix: if the owner approves that fix again, its next park is not counted.
Park(t, h) ==
    /\ phase[t] = "working"
    /\ phase' = [phase EXCEPT ![t] = "parked"] /\ by' = [by EXCEPT ![t] = "none"]
    /\ healable' = [healable EXCEPT ![t] = h]
    /\ streak' = IF by[t] = "door" THEN Min(streak + 1, KBreak) ELSE streak
    /\ door' = IF streak' = KBreak /\ by[t] = "door" /\ door = "open"
               THEN "breaker" ELSE door
    /\ UNCHANGED <<tick, fixes, check, retries, chain, used, builds, systemic, off, cap, ghost>>

\* A merged fix clears the count, but never opens a closed door.
Merge(t) ==
    /\ phase[t] = "working"
    /\ phase' = [phase EXCEPT ![t] = IF origin[t] = "doctor" THEN "landed" ELSE "merged"]
    /\ by' = [by EXCEPT ![t] = "none"]
    /\ streak' = IF origin[t] = "doctor" THEN 0 ELSE streak
    /\ UNCHANGED <<tick, healable, fixes, check, retries, chain, used, builds,
                   systemic, door, off, cap, ghost>>

Systemic == /\ systemic' = ~systemic
            /\ UNCHANGED <<phase, tick, healable, fixes, check, retries, by, chain,
                           used, builds, door, streak, off, cap, ghost>>

\* A new day may come at any moment, which allows every order of proposals the
\* code's sliding 24 hours allows, and more. Ids that no rule reads any more are
\* used again, so that running out of ids is not what stops the machine.
Forgotten(c) ==
    /\ origin[c] = "doctor" /\ phase[c] \in {"merged", "archived", "dropped"}
    /\ c \notin fixes[parent[c]] /\ by[parent[c]] # "retry"
    /\ phase[parent[c]] # "superseded"
Wipe(f, v) == [c \in Tickets |-> IF Forgotten(c) THEN v ELSE f[c]]
NewDay ==
    /\ Days /\ used' = 0 /\ builds' = 0
    /\ phase' = Wipe(phase, "none") /\ origin' = Wipe(origin, "none")
    /\ parent' = Wipe(parent, None) /\ after' = Wipe(after, "none")
    /\ healable' = Wipe(healable, FALSE)
    /\ retries' = Wipe(retries, 0) /\ chain' = Wipe(chain, 0)
    /\ UNCHANGED <<fixes, check, by, glob, ghost>>

(* ----------------------- the checkers and the clock --------------------- *)

\* k may still answer. An outside checker is not waited for: after the window
\* its answer is refused.
MayAnswer(c, k) ==
    /\ phase[c] = "proposed" /\ ~failed[c] /\ k \notin passes[c] /\ k \notin off
    /\ OthersCheck => k # proposer[c]
    /\ k \in Opt => ~ripe[c]

\* Negative control, put in MayAnswer's place by Door.lateanswer.cfg.
MayAnswerLate(c, k) ==
    phase[c] = "proposed" /\ ~failed[c] /\ k \notin passes[c] /\ k # proposer[c]

CheckPass(c, k) ==
    /\ MayAnswer(c, k) /\ passes' = [passes EXCEPT ![c] = @ \cup {k}]
    /\ UNCHANGED <<phase, tick, healable, fixes, proposer, failed, ripe, retries, by,
                   chain, used, builds, glob, ghost>>

CheckFail(c, k) ==
    /\ MayAnswer(c, k) /\ failed' = [failed EXCEPT ![c] = TRUE]
    /\ UNCHANGED <<phase, tick, healable, fixes, proposer, passes, ripe, retries, by,
                   chain, used, builds, glob, ghost>>

\* The window closes, whatever was answered in it.
Ripen(c) ==
    /\ phase[c] = "proposed" /\ ~ripe[c]
    /\ ripe' = [ripe EXCEPT ![c] = TRUE]
    /\ UNCHANGED <<phase, tick, healable, fixes, proposer, passes, failed, retries, by,
                   chain, used, builds, glob, ghost>>

Counted(c) == (IF ReqOnly THEN passes[c] \cap Req ELSE passes[c]) \ off
\* Negative control, put in Counted's place by Door.disabledpass.cfg.
CountedOff(c) == passes[c] \cap Req
Enough(c) == Cardinality(Counted(c)) >= Need

\* The required passes did not come within the limit, which is past the window.
Expire(c) ==
    /\ phase[c] = "proposed" /\ ~failed[c] /\ ripe[c] /\ ~Enough(c)
    /\ failed' = [failed EXCEPT ![c] = TRUE]
    /\ UNCHANGED <<phase, tick, healable, fixes, proposer, passes, ripe, retries, by,
                   chain, used, builds, glob, ghost>>

(* ----------------------------- the machine ------------------------------ *)

\* Whether the machine may start anything now.
MayStart == /\ ObeyBreaker => door # "breaker"
            /\ ObeyKill => door # "killed"
            /\ ObeySystemic => ~systemic
Forbidden == (IF door = "open" THEN {} ELSE {door})
             \cup (IF systemic THEN {"systemic"} ELSE {})

\* The proposals a day allows now. Door.staticcap.cfg puts AllowedAtStart in its place.
Allowed == cap
AllowedAtStart == Cap

\* The door's rules about p, the closed and systemic cases aside.
MayFix(p) ==
    /\ phase[p] = "parked"
    /\ NeedHealable => healable[p]
    /\ OwnerOnly => origin[p] = "owner"
    /\ OnePerPark => fixes[p] = {}
    /\ \A k \in Kids(p) : phase[k] \notin Unfinished
    /\ CapGuard => used < Allowed

\* q proposes c. Nothing is built. A retry is refused once p has had its one, so
\* a fix that merges always has something to do for the park it was made for.
Propose(p, c, a, q) ==
    /\ MayStart /\ MayFix(p) /\ phase[c] = "none" /\ q \notin off
    /\ (a = "retry" /\ RetryOnce) => retries[p] = 0
    /\ phase' = [phase EXCEPT ![c] = "proposed"]
    /\ origin' = [origin EXCEPT ![c] = "doctor"]
    /\ parent' = [parent EXCEPT ![c] = p] /\ after' = [after EXCEPT ![c] = a]
    /\ fixes' = [fixes EXCEPT ![p] = @ \cup {c}]
    /\ proposer' = [proposer EXCEPT ![c] = q]
    /\ used' = used + 1 /\ bad' = bad \cup Forbidden \cup (IF used < cap THEN {} ELSE {"cap"})
    /\ UNCHANGED <<healable, passes, failed, ripe, retries, by, chain, builds, glob, stale>>

\* The proposal is over: nothing about its check is read again.
EndCheck(c) ==
    /\ proposer' = [proposer EXCEPT ![c] = None] /\ passes' = [passes EXCEPT ![c] = {}]
    /\ failed' = [failed EXCEPT ![c] = FALSE] /\ ripe' = [ripe EXCEPT ![c] = FALSE]

\* The owner's rule, stated apart from the guards that keep it.
Unready(c) ==
    (IF Cardinality((passes[c] \cap Req) \ ({proposer[c]} \cup off)) >= Passes THEN {} ELSE {"unchecked"})
    \cup (IF failed[c] THEN {"vetoed"} ELSE {}) \cup (IF ripe[c] THEN {} ELSE {"unripe"})

ApproveFix(c) ==
    LET p == parent[c] IN
    /\ MayStart /\ phase[c] = "proposed" /\ Enough(c)
    /\ HeedVeto => ~failed[c]
    /\ Window => ripe[c]
    /\ PinApprove => c \in fixes[p]
    /\ phase' = [phase EXCEPT ![c] = "working"] /\ by' = [by EXCEPT ![c] = "door"]
    /\ healable' = [healable EXCEPT ![c] = TRUE]
    /\ EndCheck(c)
    /\ chain' = [chain EXCEPT ![p] = Min(@ + 1, 4)] /\ builds' = builds + 1
    /\ stale' = (stale \/ c \notin fixes[p]) /\ bad' = bad \cup Forbidden \cup Unready(c)
    /\ UNCHANGED <<tick, fixes, retries, used, glob>>

\* Failed, made for a park that is over, or caught by a closed door. If the
\* park is not over, c stays in fixes: the park has had its one proposal.
Drop(c) ==
    /\ phase[c] = "proposed"
    /\ failed[c] \/ c \notin fixes[parent[c]] \/ door # "open"
    /\ phase' = [phase EXCEPT ![c] = "dropped"] /\ EndCheck(c)
    /\ UNCHANGED <<tick, healable, fixes, retries, by, chain, used, builds, glob, ghost>>

Acts(c) == phase[parent[c]] = "parked" /\ (PinAct => c \in fixes[parent[c]])

\* Once, after a fix merges. While the machine may not start anything the step
\* is delayed, not lost; if the owner acts on p meanwhile, it does nothing.
\* A retry leaves "healable" alone: it never renews the owner's approval.
AfterFix(c) ==
    LET p == parent[c] IN
    /\ MayStart /\ phase[c] = "landed"
    /\ IF ~Acts(c)
       THEN /\ phase' = [phase EXCEPT ![c] = "merged"]
            /\ UNCHANGED <<fixes, retries, by, chain, builds, ghost>>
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
    /\ UNCHANGED <<tick, healable, check, used, glob>>

(* ------------------------------- spec ----------------------------------- *)

Owner   == \/ \E t \in Tickets : OwnerCreate(t) \/ OwnerApprove(t) \/ OwnerArchive(t)
                                 \/ OwnerEdit(t) \/ OwnerHold(t)
           \/ Close \/ Reopen \/ (\E k \in Checkers : Disable(k)) \/ (\E n \in Caps : SetCap(n))
Settle  == \E t \in Tickets : (\E h \in BOOLEAN : Park(t, h)) \/ Merge(t)
Checks  == \E c \in Tickets, k \in Checkers : CheckPass(c, k) \/ CheckFail(c, k)
Clock   == \E c \in Tickets : Ripen(c) \/ Expire(c)
Machine == \/ \E p, c \in Tickets, a \in {"retry", "supersede"}, q \in Proposers :
                 Propose(p, c, a, q)
           \/ \E c \in Tickets : ApproveFix(c) \/ Drop(c) \/ AfterFix(c)
Next    == Owner \/ Settle \/ Systemic \/ NewDay \/ Checks \/ Clock \/ Machine

SafeSpec == Init /\ [][Next]_vars
\* No checker has to answer. Strong fairness on the machine: a systemic fault may
\* come and go for ever, and a step that is due must be taken in some gap, so the
\* fault's clearing must itself trigger it.
Spec        == SafeSpec /\ WF_vars(Settle) /\ WF_vars(Clock) /\ SF_vars(Machine)
SpecWeak    == SafeSpec /\ WF_vars(Settle) /\ WF_vars(Clock) /\ WF_vars(Machine)
SpecNoClock == SafeSpec /\ WF_vars(Settle) /\ SF_vars(Machine)

(* ----------------------------- invariants ------------------------------- *)

\* Two passes from the factory's own runners, neither the proposer's nor one disabled since.
NoApprovalWithoutChecks == "unchecked" \notin bad
NoSelfCheck == \A c \in Tickets : proposer[c] \notin passes[c]
VetoHolds == "vetoed" \notin bad
WindowHolds == "unripe" \notin bad
LateAnswerRefused == \A c \in Tickets, k \in Opt : ripe[c] => ~ENABLED (CheckPass(c, k) \/ CheckFail(c, k))
DisabledRefused == \A c \in Tickets, k \in off : ~ENABLED (CheckPass(c, k) \/ CheckFail(c, k))
\* No proposal, approval, retry or supersede against a closed door or a fault.
BreakerHolds == "breaker" \notin bad
ClosedMeansClosed == "killed" \notin bad
SystemicHolds == "systemic" \notin bad
\* Reaching KBreak closes the door in the same step.
BreakerTrips == streak = KBreak => door # "open"
NoStaleAct == ~stale
\* The pins above read the record "fixes", so the record itself must be true: a
\* ticket the owner approved, edited, stopped or archived has no fix waiting to act.
ClaimEnds == \A t \in Tickets : fixes[t] # {} => phase[t] = "parked" /\ healable[t]

NoFixOfFix == \A c \in Doctors : parent[c] # None /\ origin[parent[c]] # "doctor"
\* No proposal is made while there are as many as the number allows, or more.
CapHolds == "cap" \notin bad /\ used <= MaxCap /\ (~Days => Cardinality(Doctors) <= MaxCap)
OneFixPerPark == \A p \in Tickets :
    /\ Cardinality(fixes[p]) <= 1
    /\ Cardinality({c \in Kids(p) : phase[c] \in {"proposed", "working"}}) <= 1
MachineRetryOnce == \A t \in Tickets : retries[t] <= 1
\* All work runs on the owner's approval, or on the door's with every rule kept
\* (~stale and bad = {}), or is the one machine retry.
WorkIsApproved == \A t \in Tickets : phase[t] = "working" =>
    /\ healable[t]
    /\ \/ by[t] = "owner"
       \/ /\ by[t] = "door" /\ origin[t] = "doctor" /\ retries[t] = 0
          /\ parent[t] # None /\ origin[parent[t]] = "owner"
          /\ ~stale /\ bad = {}
       \/ /\ by[t] = "retry" /\ origin[t] = "owner" /\ retries[t] = 1
          /\ ~stale /\ bad = {}
          /\ \E c \in Kids(t) : phase[c] = "merged" /\ after[c] = "retry"
\* A daily cap bounds proposals, not builds: this holds only without NewDay.
BoundedMachineWork == builds <= 2 * MaxCap
PerApproval == \A t \in Tickets : chain[t] <= 3  \* a fix, the retry, a second fix
FailedFixStops == \A c \in Doctors :
    /\ phase[c] = "parked" => ~MayFix(c) /\ ~MayFix(parent[c])
    /\ phase[c] = "dropped" /\ c \in fixes[parent[c]] => ~MayFix(parent[c])

\* Where a parked or superseded ticket can be. In all but the first, tell a person.
FixIn(t, S)   == phase[t] = "parked" /\ \E c \in fixes[t] : phase[c] \in S
Moving(t)     == FixIn(t, {"working"}) \/ (FixIn(t, {"proposed", "landed"}) /\ door = "open" /\ ~systemic)
Held(t)       == FixIn(t, {"proposed", "landed"}) /\ (door # "open" \/ systemic)
Unfixed(t)    == phase[t] = "parked" /\ fixes[t] = {}
Dropped(t)    == FixIn(t, {"dropped"})
FixFailed(t)  == FixIn(t, {"parked", "archived"})
Replaced(t)   == phase[t] = "superseded" /\ \E c \in Kids(t) : phase[c] = "merged"
NoSilentLoss == \A t \in Tickets : phase[t] \in {"parked", "superseded"} =>
    Moving(t) \/ Held(t) \/ Unfixed(t) \/ Dropped(t) \/ FixFailed(t) \/ Replaced(t)
\* Never "the fix merged, all is green, and nothing will move".
NoSpentRetry == \A t \in Tickets : ~FixIn(t, {"merged"})

(* ------------------------- temporal properties -------------------------- *)

\* A checker's step changes only the answers.
CheckersOnlyVeto == [][Checks => UNCHANGED <<phase, tick, healable, fixes, proposer, ripe,
                                             retries, by, chain, used, builds, glob>>]_vars
\* Nothing but the park of a fix the door approved, so never a merge, moves the breaker on.
OnlyParksCount == [][streak' > streak \/ (door' = "breaker" /\ door # "breaker") =>
    \E t \in Tickets : phase[t] = "working" /\ by[t] = "door" /\ phase'[t] = "parked"]_vars
\* A step that changes the number changes nothing else.
CapSpares == [][cap' # cap => UNCHANGED <<phase, tick, healable, fixes, check, retries, by, chain,
                                          used, builds, systemic, door, streak, off, ghost>>]_vars
Works == Machine \/ Checks \/ Clock
OwnerActsForever == []<><<Owner>>_vars
MachineStops == OwnerActsForever \/ <>[][~Works]_vars   \* needs no fairness
Quiesces     == OwnerActsForever \/ <>[](~ENABLED Works)
Rests        == OwnerActsForever \/ <>[](\A t \in Tickets :
    /\ phase[t] # "working"
    /\ phase[t] = "proposed" => systemic
    /\ phase[t] = "landed" => systemic \/ door # "open")

\* Reachability: TLC must find a tripped breaker with a fix still wanted.
NeverTripped == ~(door = "breaker" /\ \E p \in Tickets : MayFix(p))

Symm == Permutations(Tickets)
=============================================================================
