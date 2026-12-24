------------------------------- MODULE Lease -------------------------------
(***************************************************************************)
(* Job leases with fencing tokens. The server leases a queued job to an    *)
(* idle runner under a new token. Runners crash, stall and come back. The *)
(* server may expire any lease at any moment (an untimed timeout), and    *)
(* may cancel a job. Reports are delayed, repeated and reordered. The     *)
(* server accepts a report only for a leased job and, when Fenced, only   *)
(* with that lease's token. A runner leases only a job it may take       *)
(* (#337): a job in Picky only by a runner in Picker. Main moves at any   *)
(* moment. With FetchMain, a job starts from the main its runner fetched  *)
(* after the lease, so the main the lease names decides nothing.          *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Jobs, Runners,
          MaxGen,  \* leases per job before it parks
          Fenced,  \* the server checks the report's token
          MaxTrip, \* tripwire pauses (#259), a bound on the environment like Ticket's MaxStop
          Picky,   \* the jobs only some runners may take (#337): a lane's builds, or reviews
          Picker,  \* the runners that may take them
          MaxMain, \* versions of main, a bound on the environment
          FetchMain, \* a job starts from the main its runner fetched, not from the one its lease names
          NoJob, NoRunner
ASSUME NoJob \notin Jobs /\ NoRunner \notin Runners
ASSUME MaxGen \in Nat /\ MaxGen > 0 /\ Fenced \in BOOLEAN /\ MaxTrip \in Nat
ASSUME MaxMain \in Nat /\ MaxMain > 0 /\ FetchMain \in BOOLEAN
ASSUME Picky \subseteq Jobs /\ Picker \subseteq Runners

\* Which runner may take which job: a constant relation.
Can == {<<r, j>> \in Runners \X Jobs: j \in Picky => r \in Picker}
\* AllSettle needs no new fairness, only that every job has a runner that may take it
\* (TLC: with Picker = {} and Picky = {j1}, j1 waits forever).
ASSUME \A j \in Jobs: \E r \in Runners: <<r, j>> \in Can

MaxTok == Cardinality(Jobs) * MaxGen  \* every lease gets a new token
Outs == {"ok", "fail", "leak"}
Msgs == [job: Jobs, tok: 1..MaxTok, out: Outs]

VARIABLES
    st,      \* st[j]: "queued", "leased", "succeeded" or "parked"
    gen,     \* gen[j]: leases issued for j
    tok,     \* tok[j]: the live lease's token, 0 when j is not leased
    holder,  \* holder[j]: the runner the live lease was issued to
    next,    \* the next token
    rjob,    \* rjob[r]: the job runner r works on, NoJob when idle
    rtok,    \* rtok[r]: the token runner r works under
    paused,  \* paused[r]: runner r leaked the token or tripped the tripwire, and awaits Ack
    net,     \* reports sent; a set, so delivery may repeat and reorder
    stale,   \* ghost: the server accepted a report from a dead lease
    nTrip,   \* model-only: Trip steps taken, bounded by MaxTrip
    main,    \* the version of main on GitHub
    low,     \* low[r]: main when r's lease was granted; 0 once r has its base, or is idle
    old      \* ghost: a job started from a main older than the one at its grant

vars == <<st, gen, tok, holder, next, rjob, rtok, paused, net, stale, nTrip, main, low, old>>
mains == <<main, low, old>>

TypeOK ==
    /\ st \in [Jobs -> {"queued", "leased", "succeeded", "parked"}]
    /\ gen \in [Jobs -> 0..MaxGen]
    /\ tok \in [Jobs -> 0..MaxTok]
    /\ holder \in [Jobs -> Runners \cup {NoRunner}]
    /\ next \in 1..(MaxTok + 1)
    /\ rjob \in [Runners -> Jobs \cup {NoJob}]
    /\ rtok \in [Runners -> 0..MaxTok]
    /\ paused \in [Runners -> BOOLEAN]
    /\ net \subseteq Msgs
    /\ stale \in BOOLEAN
    /\ nTrip \in 0..MaxTrip
    /\ main \in 1..MaxMain /\ low \in [Runners -> 0..MaxMain] /\ old \in BOOLEAN

Init ==
    /\ st = [j \in Jobs |-> "queued"] /\ gen = [j \in Jobs |-> 0]
    /\ tok = [j \in Jobs |-> 0] /\ holder = [j \in Jobs |-> NoRunner]
    /\ next = 1
    /\ rjob = [r \in Runners |-> NoJob] /\ rtok = [r \in Runners |-> 0]
    /\ paused = [r \in Runners |-> FALSE]
    /\ net = {} /\ stale = FALSE /\ nTrip = 0
    /\ main = 1 /\ low = [r \in Runners |-> 0] /\ old = FALSE

Lease(r, j) ==
    /\ <<r, j>> \in Can
    /\ rjob[r] = NoJob /\ ~paused[r] /\ st[j] = "queued"
    /\ st' = [st EXCEPT ![j] = "leased"]
    /\ gen' = [gen EXCEPT ![j] = @ + 1]
    /\ tok' = [tok EXCEPT ![j] = next]
    /\ holder' = [holder EXCEPT ![j] = r]
    /\ rjob' = [rjob EXCEPT ![r] = j]
    /\ rtok' = [rtok EXCEPT ![r] = next]
    /\ next' = next + 1
    /\ low' = [low EXCEPT ![r] = main]
    /\ UNCHANGED <<paused, net, stale, nTrip, main, old>>

Forget(r) == /\ rjob' = [rjob EXCEPT ![r] = NoJob] /\ rtok' = [rtok EXCEPT ![r] = 0]
             /\ low' = [low EXCEPT ![r] = 0]

\* Anyone merges into main, the factory included.
MainMoves ==
    /\ main < MaxMain /\ main' = main + 1
    /\ UNCHANGED <<st, gen, tok, holder, next, rjob, rtok, paused, net, stale, nTrip, low, old>>

\* The runner takes the main its job starts from: the one GitHub has now. Without
\* FetchMain, the one the lease names, which the factory read at any time before it.
Fetch(r) ==
    /\ low[r] # 0
    /\ \E b \in IF FetchMain THEN {main} ELSE 1..low[r]: old' = (old \/ b < low[r])
    /\ low' = [low EXCEPT ![r] = 0]
    /\ UNCHANGED <<st, gen, tok, holder, next, rjob, rtok, paused, net, stale, nTrip, main>>

\* The runner reports its outcome and goes idle. Without a base it can only fail.
Finish(r, o) ==
    /\ rjob[r] # NoJob /\ (low[r] # 0 => o = "fail")
    /\ net' = net \cup {[job |-> rjob[r], tok |-> rtok[r], out |-> o]}
    /\ Forget(r)
    /\ UNCHANGED <<st, gen, tok, holder, next, paused, stale, nTrip, main, old>>

\* The runner dies without a report.
Crash(r) ==
    /\ rjob[r] # NoJob
    /\ Forget(r)
    /\ UNCHANGED <<st, gen, tok, holder, next, paused, net, stale, nTrip, main, old>>

\* A heartbeat answer tells the runner its lease is gone, and it stops.
LeaseLost(r) ==
    /\ rjob[r] # NoJob /\ tok[rjob[r]] # rtok[r]
    /\ Forget(r)
    /\ UNCHANGED <<st, gen, tok, holder, next, paused, net, stale, nTrip, main, old>>

Retry(j) == st' = [st EXCEPT ![j] = IF gen[j] < MaxGen THEN "queued" ELSE "parked"]

Release(j) == tok' = [tok EXCEPT ![j] = 0] /\ holder' = [holder EXCEPT ![j] = NoRunner]

\* The server times a lease out. Untimed: it may happen at any moment, even
\* while the runner still works, which is how zombies arise.
Expire(j) ==
    /\ st[j] = "leased"
    /\ Retry(j) /\ Release(j)
    /\ UNCHANGED <<gen, next, rjob, rtok, paused, net, stale, nTrip, mains>>

\* The ticket no longer wants this job: a human held it, or its PR closed.
\* A running runner learns of it from its next heartbeat (LeaseLost).
Cancel(j) ==
    /\ st[j] \in {"queued", "leased"}
    /\ st' = [st EXCEPT ![j] = "parked"] /\ Release(j)
    /\ UNCHANGED <<gen, next, rjob, rtok, paused, net, stale, nTrip, mains>>

Accepts(m) == st[m.job] = "leased" /\ (Fenced => tok[m.job] = m.tok)

\* Quantified over the constant Msgs in Next, not over net, so that TLC names
\* this action in its state graph. The first conjunct keeps the meaning.
\* A leak settles the job and pauses the runner holding the lease until Ack.
Deliver(m) ==
    /\ m \in net /\ Accepts(m)
    /\ stale' = (stale \/ tok[m.job] # m.tok)
    /\ IF m.out = "fail" THEN Retry(m.job) ELSE st' = [st EXCEPT ![m.job] = "succeeded"]
    /\ paused' = IF m.out = "leak" THEN [paused EXCEPT ![holder[m.job]] = TRUE] ELSE paused
    /\ Release(m.job)
    /\ UNCHANGED <<gen, next, rjob, rtok, net, nTrip, mains>>

\* The tripwire (#259): two tickets in a row ran out of attempts on failed jobs, with no
\* successful build between them, so the server pauses the runner of the last
\* failed attempt until Ack. Its count lives in the server, not here; nTrip
\* bounds how often the environment trips it, as each trip needs new parks.
Trip(r) ==
    /\ ~paused[r] /\ nTrip < MaxTrip
    /\ paused' = [paused EXCEPT ![r] = TRUE]
    /\ nTrip' = nTrip + 1
    /\ UNCHANGED <<st, gen, tok, holder, next, rjob, rtok, net, stale, mains>>

\* The owner acknowledged the runner's fault (for a leak, after rotating its token).
Ack(r) ==
    /\ paused[r]
    /\ paused' = [paused EXCEPT ![r] = FALSE]
    /\ UNCHANGED <<st, gen, tok, holder, next, rjob, rtok, net, stale, nTrip, mains>>

Settled(j) == st[j] \in {"succeeded", "parked"}

\* Every job settled: stuttering here is not a deadlock.
Done == (\A j \in Jobs: Settled(j)) /\ UNCHANGED vars

Next ==
    \/ \E r \in Runners, j \in Jobs: Lease(r, j)
    \/ \E r \in Runners, o \in Outs: Finish(r, o)
    \/ \E r \in Runners: Crash(r) \/ LeaseLost(r) \/ Fetch(r) \/ Trip(r) \/ Ack(r)
    \/ \E j \in Jobs: Expire(j) \/ Cancel(j)
    \/ \E m \in Msgs: Deliver(m)
    \/ MainMoves
    \/ Done

\* Fairness over whole action classes, not per runner or per message: the
\* server and the runners keep working, but crashes never have to happen.
\* Provided the owner acknowledges any paused runner, every job settles.
Spec == /\ Init /\ [][Next]_vars
        /\ WF_vars(\E r \in Runners, j \in Jobs: Lease(r, j))
        /\ WF_vars(\E r \in Runners, o \in Outs: Finish(r, o))
        /\ WF_vars(\E j \in Jobs: Expire(j))
        /\ WF_vars(\E m \in Msgs: Deliver(m))
        /\ WF_vars(\E r \in Runners: Ack(r))

\* Negative control: without fairness on Expire, a crashed runner's lease never expires.
SpecNoExpire == /\ Init /\ [][Next]_vars
                /\ WF_vars(\E r \in Runners, j \in Jobs: Lease(r, j))
                /\ WF_vars(\E r \in Runners, o \in Outs: Finish(r, o))
                /\ WF_vars(\E m \in Msgs: Deliver(m))
                /\ WF_vars(\E r \in Runners: Ack(r))

(* --------------------------- properties --------------------------------- *)

OneLiveHolder == \A j \in Jobs:
    Cardinality({r \in Runners: rjob[r] = j /\ tok[j] # 0 /\ rtok[r] = tok[j]}) <= 1

LeaseShape == \A j \in Jobs:
    /\ (st[j] = "leased") <=> (tok[j] # 0)
    /\ (tok[j] # 0) <=> (holder[j] # NoRunner)

LiveTokenIsHolders == \A r \in Runners:
    (rjob[r] # NoJob /\ rtok[r] = tok[rjob[r]]) => holder[rjob[r]] = r

NoStaleAccept == ~stale

\* No job starts from a main older than the one GitHub had when its lease was granted.
FreshBase == ~old

NoLeaseWhilePaused == [][\A r \in Runners, j \in Jobs:
    (holder[j] # r /\ holder'[j] = r) => ~paused[r]]_vars

AllSettle == \A j \in Jobs: <>Settled(j)
SettledStays == [][\A j \in Jobs: Settled(j) => st'[j] = st[j]]_vars
=============================================================================
