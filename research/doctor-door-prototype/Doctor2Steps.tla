---------------------------- MODULE Doctor2Steps ----------------------------
(* Doctor2.tla with one owner action only (creating one ticket) and nothing *)
(* systemic: count the steps that follow it.                                *)
EXTENDS Doctor2
CONSTANTS MaxMach, MaxCheck, MaxAll
VARIABLES mach, chk, all   \* machine steps, checker answers, and all steps
SInit == Init /\ mach = 0 /\ chk = 0 /\ all = 0
SNext == \/ /\ \A t \in Tickets : phase[t] = "none"
            /\ Owner /\ door' = "open" /\ UNCHANGED <<mach, chk, all>>
         \/ Settle /\ all' = all + 1 /\ UNCHANGED <<mach, chk>>
         \/ Checks /\ all' = all + 1 /\ chk' = chk + 1 /\ UNCHANGED mach
         \/ Machine /\ all' = all + 1 /\ mach' = mach + 1 /\ UNCHANGED chk
SSpec == SInit /\ [][SNext]_<<vars, mach, chk, all>>
MachBound == mach <= MaxMach
CheckBound == chk <= MaxCheck
AllBound == all <= MaxAll
=============================================================================
