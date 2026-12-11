------------------------------- MODULE Queue -------------------------------
(***************************************************************************)
(* Several tickets sharing one main branch, and the merge slot between    *)
(* them. Building and reviewing are abstracted away: a ticket arrives     *)
(* ready, with CI passed on a head that contains some version of main,    *)
(* current or older. Tickets wait in arrival order. Once ready, only the  *)
(* slot holder may bring main into its branch, run CI on the result, and  *)
(* call the merge. A ticket may leave the line and come back. People      *)
(* outside the factory advance main, and the owner stops tickets.         *)
(*                                                                         *)
(* This is the composition Ticket.tla assumes in SlotGrant: the slot is   *)
(* exclusive, every waiter gets it, and a waiting ticket spends no CI.    *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Tickets,
          MaxWork,     \* reworks per ticket before it parks
          MaxAdvance,  \* merges into main by anyone else
          MaxFail,     \* merge calls that fail though main has not moved
          UseSlot,     \* one ticket at the front at a time, first come first
          StrictBase,  \* GitHub refuses to merge a head that is behind main
          None
ASSUME None \notin Tickets
ASSUME {MaxWork, MaxAdvance, MaxFail} \subseteq Nat /\ {UseSlot, StrictBase} \subseteq BOOLEAN

MaxMain == Cardinality(Tickets) + MaxAdvance

VARIABLES
    st,        \* st[t]: work, queued, front, testing, merging, merged, parked
    base,      \* base[t]: the version of main that t's head contains
    tested,    \* tested[t]: CI passed on t's current head
    work,      \* work[t]: reworks used
    queue,     \* the waiting tickets, oldest first
    holder,    \* the ticket holding the merge slot, or None
    main,      \* the version of main: one more per merge
    grants,    \* ghost: grants[t] counts t's turns at the front
    upd,       \* ghost: upd[t] counts CI runs spent re-testing t at the front
    nAdvance,  \* merges into main by anyone else, so far
    nFail,     \* failed merge calls, so far
    bad        \* ghost: a head merged that was never tested on the main it met

vars == <<st, base, tested, work, queue, holder, main, grants, upd, nAdvance,
          nFail, bad>>

States == {"work", "queued", "front", "testing", "merging", "merged", "parked"}
AtFront(t) == st[t] \in {"front", "testing", "merging"}
Settled(t) == st[t] \in {"merged", "parked"}
Without(q, t) == SelectSeq(q, LAMBDA x: x # t)

TypeOK ==
    /\ st \in [Tickets -> States]
    /\ base \in [Tickets -> 0..MaxMain]
    /\ tested \in [Tickets -> BOOLEAN]
    /\ work \in [Tickets -> 0..MaxWork]
    /\ queue \in Seq(Tickets)
    /\ holder \in Tickets \cup {None}
    /\ main \in 0..MaxMain
    /\ grants \in [Tickets -> Nat] /\ upd \in [Tickets -> Nat]
    /\ nAdvance \in 0..MaxAdvance /\ nFail \in 0..MaxFail
    /\ bad \in BOOLEAN

Init ==
    /\ st = [t \in Tickets |-> "work"] /\ base = [t \in Tickets |-> 0]
    /\ tested = [t \in Tickets |-> FALSE] /\ work = [t \in Tickets |-> 0]
    /\ queue = <<>> /\ holder = None /\ main = 0
    /\ grants = [t \in Tickets |-> 0] /\ upd = [t \in Tickets |-> 0]
    /\ nAdvance = 0 /\ nFail = 0 /\ bad = FALSE

Release(t) == holder' = IF holder = t THEN None ELSE holder

\* Built, tested and reviewed: t joins the back of the queue. Its head was
\* tested on the main it was built from, which may already be behind.
Ready(t) ==
    /\ st[t] = "work"
    /\ st' = [st EXCEPT ![t] = "queued"]
    /\ \E b \in 0..main: base' = [base EXCEPT ![t] = b]
    /\ tested' = [tested EXCEPT ![t] = TRUE]
    /\ queue' = Append(queue, t)
    /\ UNCHANGED <<work, holder, main, grants, upd, nAdvance, nFail, bad>>

\* The slot goes to the oldest waiter, when it is free.
Grant(t) ==
    /\ st[t] = "queued"
    /\ UseSlot => holder = None /\ Head(queue) = t
    /\ st' = [st EXCEPT ![t] = "front"]
    /\ queue' = Without(queue, t)
    /\ holder' = IF UseSlot THEN t ELSE holder
    /\ grants' = [grants EXCEPT ![t] = @ + 1]
    /\ UNCHANGED <<base, tested, work, main, upd, nAdvance, nFail, bad>>

\* The change must be reworked: give up the slot; park once the budget is spent.
Rework(t) ==
    /\ Release(t)
    /\ IF work[t] < MaxWork
       THEN /\ work' = [work EXCEPT ![t] = @ + 1]
            /\ st' = [st EXCEPT ![t] = "work"]
       ELSE st' = [st EXCEPT ![t] = "parked"] /\ UNCHANGED work

\* Main moved since t was tested: bring it in and test the result.
Update(t) ==
    /\ st[t] = "front" /\ base[t] # main
    /\ st' = [st EXCEPT ![t] = "testing"]
    /\ base' = [base EXCEPT ![t] = main] /\ tested' = [tested EXCEPT ![t] = FALSE]
    /\ upd' = [upd EXCEPT ![t] = @ + 1]
    /\ UNCHANGED <<work, queue, holder, main, grants, nAdvance, nFail, bad>>

\* Main does not merge cleanly into t.
Conflict(t) ==
    /\ st[t] = "front" /\ base[t] # main
    /\ Rework(t)
    /\ UNCHANGED <<base, tested, queue, main, grants, upd, nAdvance, nFail, bad>>

CiPass(t) ==
    /\ st[t] = "testing"
    /\ st' = [st EXCEPT ![t] = "front"] /\ tested' = [tested EXCEPT ![t] = TRUE]
    /\ UNCHANGED <<base, work, queue, holder, main, grants, upd, nAdvance, nFail, bad>>

CiFail(t) ==
    /\ st[t] = "testing"
    /\ Rework(t)
    /\ UNCHANGED <<base, tested, queue, main, grants, upd, nAdvance, nFail, bad>>

\* The factory calls the merge on what it knows: tested, and up to date.
Request(t) ==
    /\ st[t] = "front" /\ tested[t] /\ base[t] = main
    /\ st' = [st EXCEPT ![t] = "merging"]
    /\ UNCHANGED <<base, tested, work, queue, holder, main, grants, upd, nAdvance, nFail, bad>>

\* GitHub answers. Main may have moved since the call was made.
Merged(t) ==
    /\ st[t] = "merging"
    /\ StrictBase => base[t] = main
    /\ st' = [st EXCEPT ![t] = "merged"]
    /\ bad' = (bad \/ base[t] # main)
    /\ main' = main + 1
    /\ Release(t)
    /\ UNCHANGED <<base, tested, work, queue, grants, upd, nAdvance, nFail>>

Refused(t) ==
    /\ st[t] = "merging" /\ StrictBase /\ base[t] # main
    /\ st' = [st EXCEPT ![t] = "front"]
    /\ UNCHANGED <<base, tested, work, queue, holder, main, grants, upd, nAdvance, nFail, bad>>

\* The merge call fails though main has not moved: the head moved, or
\* GitHub erred. t is back to deciding, and still holds the slot.
Failed(t) ==
    /\ st[t] = "merging" /\ nFail < MaxFail
    /\ nFail' = nFail + 1
    /\ st' = [st EXCEPT ![t] = "front"]
    /\ UNCHANGED <<base, tested, work, queue, holder, main, grants, upd, nAdvance, bad>>

\* t leaves the line or the front and will come back: its head moved, or an
\* approval it needs went missing.
Leave(t) ==
    /\ st[t] \in {"queued", "front", "testing"}
    /\ queue' = Without(queue, t)
    /\ Rework(t)
    /\ UNCHANGED <<base, tested, main, grants, upd, nAdvance, nFail, bad>>

\* Someone outside the factory merges into main.
Outside ==
    /\ nAdvance < MaxAdvance
    /\ nAdvance' = nAdvance + 1 /\ main' = main + 1
    /\ UNCHANGED <<st, base, tested, work, queue, holder, grants, upd, nFail, bad>>

\* t stops for good, from anywhere: the owner stops it, its PR is closed, or
\* a budget runs out. From a merge call, only by the call's own answer.
Stop(t) ==
    /\ st[t] \in {"work", "queued", "front", "testing", "merging"}
    /\ st' = [st EXCEPT ![t] = "parked"]
    /\ queue' = Without(queue, t)
    /\ Release(t)
    /\ UNCHANGED <<base, tested, work, main, grants, upd, nAdvance, nFail, bad>>

\* Every ticket settled: stuttering here is not a deadlock.
Done == (\A t \in Tickets: Settled(t)) /\ UNCHANGED vars

Arrive == \E t \in Tickets: Ready(t)
Turn   == \E t \in Tickets: Grant(t)
Front  == \E t \in Tickets: Update(t) \/ Conflict(t) \/ Request(t)
CiEnds == \E t \in Tickets: CiPass(t) \/ CiFail(t)
Answer == \E t \in Tickets: Merged(t) \/ Refused(t) \/ Failed(t)

Next ==
    \/ Arrive \/ Turn \/ Front \/ CiEnds \/ Answer
    \/ Outside
    \/ \E t \in Tickets: Leave(t) \/ Stop(t)
    \/ Done

\* The factory, CI and GitHub keep answering. Nobody outside has to act.
Spec == /\ Init /\ [][Next]_vars
        /\ WF_vars(Arrive) /\ WF_vars(Turn) /\ WF_vars(Front)
        /\ WF_vars(CiEnds) /\ WF_vars(Answer)

\* Negative control: without fairness on Front, the front ticket never advances.
SpecNoFront == /\ Init /\ [][Next]_vars
               /\ WF_vars(Arrive) /\ WF_vars(Turn)
               /\ WF_vars(CiEnds) /\ WF_vars(Answer)

(* --------------------------- properties --------------------------------- *)

\* One ticket at the front, and the queue is exactly the waiting tickets.
SlotShape ==
    /\ \A t \in Tickets: AtFront(t) <=> holder = t
    /\ \A t \in Tickets: (st[t] = "queued") <=> (\E i \in 1..Len(queue): queue[i] = t)
    /\ Len(queue) = Cardinality({t \in Tickets: st[t] = "queued"})

\* Every merged head was tested on the main it was merged into.
MainGreen == ~bad

\* Only Update clears tested, into testing; only CiPass, which sets it, returns.
FrontTested == \A t \in Tickets: st[t] = "front" => tested[t]

\* A ticket is re-tested at most once per turn at the front, plus once for
\* each merge made by someone outside: waiting costs no CI.
CiLinear == \A t \in Tickets: upd[t] <= grants[t] + nAdvance

\* Every waiting ticket gets its turn, or is stopped.
NoStarve == \A t \in Tickets: (st[t] = "queued") ~> (st[t] # "queued")
AllSettle == \A t \in Tickets: <>Settled(t)
SettledStays == [][\A t \in Tickets: Settled(t) => st'[t] = st[t]]_vars
=============================================================================
