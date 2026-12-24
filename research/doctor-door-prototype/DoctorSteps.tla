---------------------------- MODULE DoctorSteps -----------------------------
(* Doctor.tla with one owner action only (creating one ticket): count the   *)
(* steps that follow it. Answers "the longest machine-only sequence".       *)
EXTENDS Doctor
CONSTANTS MaxMach, MaxAll
VARIABLES mach, all   \* machine steps, and machine plus environment steps
SInit == Init /\ mach = 0 /\ all = 0
SNext == \/ /\ \A t \in Tickets : phase[t] = "none"
            /\ Owner /\ UNCHANGED <<mach, all>>
         \/ Settle /\ all' = all + 1 /\ UNCHANGED mach
         \/ Machine /\ all' = all + 1 /\ mach' = mach + 1
         \/ Wait /\ UNCHANGED <<mach, all>>
SSpec == SInit /\ [][SNext]_<<vars, mach, all>>
MachBound == mach <= MaxMach
AllBound == all <= MaxAll
=============================================================================
