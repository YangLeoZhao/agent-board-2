# derive TicketDoctor2.tla from Ticket.tla: an idle ticket may be a doctor's proposal,
# checked by the checkers and then approved by the machine
import sys,re
s=open(sys.argv[1]).read()
def r(a,b):
    global s
    assert a in s,a
    s=s.replace(a,b,1)
r('MODULE Ticket -','MODULE TicketDoctor2 -')
r('    StrictBase,  \\*','    Mode,        \\* "own": MachineApprove; "reuse": the machine calls Approve\'s effects\n    StrictBase,  \\*')
r('    breach      \\* ghost','    checked,    \\* all checkers passed the current text of this proposal\n    passed,     \\* the checkers passed this proposal once, whatever its text now\n    unread,     \\* ghost: the machine approved a text the checkers did not pass\n    breach      \\* ghost')
s=s.replace('breach>>','breach, checked, passed, unread>>').replace('mrec>>','mrec, checked, passed, unread>>')
r('    /\\ mrec = NoRec\n','    /\\ mrec = NoRec /\\ checked = FALSE /\\ passed = FALSE /\\ unread = FALSE\n')
e=s.index('Edit ==\n'); f=s.index('Stop ==\n')
b=s[e:f]; assert 'checked, passed, unread>>' in b
s=s[:e]+'''\\* All checkers passed the text as it is now.
ChecksPass ==
    /\\ phase = "idle" /\\ nApprove = 0 /\\ ~checked /\\ checked' = TRUE /\\ passed' = TRUE
    /\\ UNCHANGED <<phase, job, jobFresh, approved, specOk, env, revOk, revAt,
                   pinned, slot, halted, work, envs, cnt, mrec, breach, unread>>

\\* The machine approves a proposal: only a first approval, only from idle.
\\* In "reuse" mode it calls Approve once it has the passes, whatever the text is now.
MachineApprove ==
    /\\ phase = "idle" /\\ nApprove = 0 /\\ ~halted
    /\\ Mode = "own" => checked
    /\\ Mode = "reuse" => passed
    /\\ unread' = (unread \\/ ~checked)
    /\\ approved' = TRUE /\\ specOk' = TRUE
    /\\ StartJob("build")
    /\\ UNCHANGED <<env, revOk, revAt, pinned, halted, work, envs, cnt, mrec,
                   breach, checked, passed>>

'''+b.replace('checked, passed, unread>>','passed, unread>>').replace("specOk' = FALSE\n","specOk' = FALSE /\\ checked' = FALSE\n")+s[f:]
r('    \\/ Approve \\/ Edit','    \\/ Approve \\/ ChecksPass \\/ MachineApprove \\/ Edit')
r('NoHaltBreach ==','MachineReadsChecks == ~unread  \\* the machine approves only what the checkers passed\nNoHaltBreach ==')
open('TicketDoctor2.tla','w').write(s)
base=open(sys.argv[2]).read().replace('MaxApprove = 2','MaxApprove = 1')
def w(n,exp,mode,inv=None):
    b=base.replace('    StrictBase',f'    Mode = "{mode}"\n    StrictBase',1)
    b=re.sub(r'^\\\* expect: .*',lambda m:'\\* expect: '+exp,b,count=1)
    b=b[:b.index('INVARIANTS')]+'INVARIANT '+inv+'\n' if inv else b.replace('INVARIANTS\n','INVARIANTS\n    MachineReadsChecks\n',1)
    open(n+'.cfg','w').write(b)
w('TicketDoctor2','pass','own')
w('TicketDoctor2.reuse','violates MachineReadsChecks','reuse','MachineReadsChecks')
w('TicketDoctor2.reuse-blind','pass','reuse','WorkNeedsApproval')
