------------------------------- MODULE Order -------------------------------
(***************************************************************************)
(* Tickets that come after other tickets. A ticket names earlier tickets, *)
(* and the factory starts it by itself once all it names have merged.     *)
(*                                                                         *)
(* Each ticket is abstracted to where it stands: "wait" is a ticket       *)
(* approved and not started, in Ticket.tla "build" with its job not       *)
(* leased yet; Start is the lease of that job, and "work" is the rest of  *)
(* Ticket.tla up to the merge. The owner files, approves, edits, stops    *)
(* and archives; the factory starts, merges and parks, and raises the     *)
(* alarm that a waiting ticket is blocked: it waits, directly or further  *)
(* back, for a ticket only the owner moves. The door closes a parked      *)
(* ticket once a later one, its fix, has merged: for the order it merged. *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANT N  \* the tickets, numbered 1..N as they are filed
ASSUME N \in Nat

Tickets == 1..N

VARIABLES
    st,     \* st[t]: none, idle, wait, work, hold, parked, archived, merged
    after,  \* after[t]: the tickets t names, which merge before it starts
    told    \* told[t]: the alarm that t is blocked is raised

vars == <<st, after, told>>

States == {"none", "idle", "wait", "work", "hold", "parked", "archived", "merged"}
\* Only the owner moves these on; the door closes a parked one (Supersede).
OwnerMoves == {"idle", "hold", "parked", "archived"}

\* What t may name, when it is filed and at every edit. Every earlier ticket
\* exists, as tickets are numbered as they are filed. "One that exists" would
\* not do: an edit could name a later ticket that waits for t.
Nameable(t) == {d \in Tickets: d < t}
\* The negative control's rule: any filed ticket.
Filed(t) == {d \in Tickets: st[d] # "none"}

\* All t names have merged.
Ready(t) == \A d \in after[t]: st[d] = "merged"
\* The negative controls': a start, or a close, that does not look.
AnyTime(t) == TRUE

\* A later ticket has merged: for the door's close, it stands for the fix.
Fixed(t) == \E c \in Tickets: c > t /\ st[c] = "merged"

\* All t waits for, and what those wait for in turn: the smallest closed set.
Closed(t, S) == after[t] \subseteq S /\ \A d \in S: after[d] \subseteq S
Waits(t) == LET C == {S \in SUBSET Tickets: Closed(t, S)}
            IN {d \in Tickets: \A S \in C: d \in S}
\* Of those, the ones only the owner moves.
Blockers(t) == {d \in Waits(t): st[d] \in OwnerMoves}
Blocked(t) == st[t] = "wait" /\ Blockers(t) # {}

TypeOK ==
    /\ st \in [Tickets -> States]
    /\ after \in [Tickets -> SUBSET Tickets]
    /\ told \in [Tickets -> BOOLEAN]

Init ==
    /\ st = [t \in Tickets |-> "none"]
    /\ after = [t \in Tickets |-> {}]
    /\ told = [t \in Tickets |-> FALSE]

(* ------------------------------ the owner ------------------------------- *)

\* The owner files the next ticket, naming earlier ones.
File(t) ==
    /\ st[t] = "none" /\ \A d \in Tickets: d < t => st[d] # "none"
    /\ st' = [st EXCEPT ![t] = "idle"]
    /\ \E A \in SUBSET Nameable(t): after' = [after EXCEPT ![t] = A]
    /\ UNCHANGED told

Approve(t) ==
    /\ st[t] \in {"idle", "hold", "parked"}
    /\ st' = [st EXCEPT ![t] = "wait"]
    /\ UNCHANGED <<after, told>>

\* An edit of the list takes the approval back, as any edit: as Ticket.tla's
\* Hold, an idle or parked ticket stays, any other holds.
Edit(t) ==
    /\ st[t] \in {"idle", "wait", "work", "hold", "parked"}
    /\ st' = [st EXCEPT ![t] = IF @ \in {"idle", "parked"} THEN @ ELSE "hold"]
    /\ \E A \in SUBSET Nameable(t): after' = [after EXCEPT ![t] = A]
    /\ UNCHANGED told

Stop(t) ==
    /\ st[t] \in {"wait", "work"}
    /\ st' = [st EXCEPT ![t] = "hold"]
    /\ UNCHANGED <<after, told>>

Archive(t) ==
    /\ st[t] \in {"idle", "hold", "parked"}
    /\ st' = [st EXCEPT ![t] = "archived"]
    /\ UNCHANGED <<after, told>>

(* ----------------------------- the factory ------------------------------ *)

\* The lease of a waiting ticket's job, once all it names have merged.
Start(t) ==
    /\ st[t] = "wait" /\ Ready(t)
    /\ st' = [st EXCEPT ![t] = "work"]
    /\ UNCHANGED <<after, told>>

Merge(t) ==
    /\ st[t] = "work"
    /\ st' = [st EXCEPT ![t] = "merged"]
    /\ UNCHANGED <<after, told>>

Park(t) ==
    /\ st[t] = "work"
    /\ st' = [st EXCEPT ![t] = "parked"]
    /\ UNCHANGED <<after, told>>

(* ------------------------------- the door ------------------------------- *)

\* The door closes a parked ticket once its fix, a later ticket, has merged:
\* for the order the closed ticket has merged. It closes only a ticket all of
\* whose names have merged, as it closes only one built and not edited since.
Supersede(t) ==
    /\ st[t] = "parked" /\ Ready(t) /\ Fixed(t)
    /\ st' = [st EXCEPT ![t] = "merged"]
    /\ UNCHANGED <<after, told>>

\* The alarm follows Blocked: raised while t is blocked, lowered once it is not.
Tell(t) ==
    /\ told[t] # Blocked(t)
    /\ told' = [told EXCEPT ![t] = Blocked(t)]
    /\ UNCHANGED <<st, after>>

\* Every ticket merged or archived: stuttering here is not a deadlock.
Done == (\A t \in Tickets: st[t] \in {"merged", "archived"}) /\ UNCHANGED vars

Owner   == \E t \in Tickets: File(t) \/ Approve(t) \/ Edit(t) \/ Stop(t) \/ Archive(t)
Factory == \E t \in Tickets: Start(t) \/ Merge(t) \/ Park(t)
Alarm   == \E t \in Tickets: Tell(t)
Door    == \E t \in Tickets: Supersede(t)

Next == Owner \/ Factory \/ Alarm \/ Door \/ Done

\* The factory's four are fair, for each ticket. The owner and the door need not act.
FactoryFair == \A t \in Tickets: WF_vars(Start(t)) /\ WF_vars(Merge(t)) /\ WF_vars(Park(t))
Spec == Init /\ [][Next]_vars /\ FactoryFair /\ \A t \in Tickets: WF_vars(Tell(t))

\* Negative control, and the four-ticket check: no alarm.
SpecSilent == Init /\ [][Owner \/ Factory \/ Door \/ Done]_vars /\ FactoryFair

\* A chain, each ticket naming the one before, all approved at once; nothing
\* parks and the owner does nothing more.
ChainInit ==
    /\ st = [t \in Tickets |-> "wait"]
    /\ after = [t \in Tickets |-> {d \in Tickets: d = t - 1}]
    /\ told = [t \in Tickets |-> FALSE]
ChainSpec == /\ ChainInit /\ [][(\E t \in Tickets: Start(t) \/ Merge(t)) \/ Done]_vars
             /\ \A t \in Tickets: WF_vars(Start(t)) /\ WF_vars(Merge(t))

(* --------------------------- properties --------------------------------- *)

\* None works or has merged before all it names have merged. Spelled out, not
\* Ready, which the negative control replaces.
Ordered == \A t \in Tickets: st[t] \in {"work", "merged"} =>
               \A d \in after[t]: st[d] = "merged"

\* A ticket names only earlier tickets. Spelled out, not Nameable, which the
\* negative control replaces.
OnlyEarlier == \A t \in Tickets: \A d \in after[t]: d < t

\* Every set of tickets has one that names none of the set: no ticket waits,
\* however far back, for itself.
NoLoop == \A S \in SUBSET Tickets: S # {} => \E t \in S: after[t] \cap S = {}

\* A waiting ticket may start, or is blocked, or waits for one on its way.
NeverForgotten ==
    \A t \in Tickets: st[t] = "wait" =>
        \/ Ready(t)
        \/ Blockers(t) # {}
        \/ \E d \in Waits(t): st[d] \in {"wait", "work"}

\* Work begins from an approval alone.
OnlyApproved == [][\A t \in Tickets: st[t] # "work" /\ st'[t] = "work" => st[t] = "wait"]_vars

\* A ticket merges from work, or from parked once a later ticket, its fix, has
\* merged. Spelled out, not Fixed, which the negative control replaces.
FixFirst == [][\A t \in Tickets: st[t] # "merged" /\ st'[t] = "merged" =>
                   \/ st[t] = "work"
                   \/ st[t] = "parked" /\ \E c \in Tickets: c > t /\ st[c] = "merged"]_vars

\* A waiting ticket whose names have all merged starts, unless the owner moves it first.
Starts == \A t \in Tickets: (st[t] = "wait" /\ Ready(t)) ~> (st[t] # "wait")

\* A blocked ticket's alarm is raised, unless it stops being blocked first.
Tells == \A t \in Tickets: Blocked(t) ~> (told[t] \/ ~Blocked(t))

\* A raised alarm is lowered once the ticket is not blocked, unless it is again first.
Untells == \A t \in Tickets: (told[t] /\ ~Blocked(t)) ~> (~told[t] \/ Blocked(t))

\* The chain: every ticket merges.
AllMerge == <>(\A t \in Tickets: st[t] = "merged")
=============================================================================
