# derive TicketDoctor.tla from the repository's Ticket.tla: born-approved, and one machine retry
import sys,re
s=open(sys.argv[1]).read()
def r(a,b,n=1):
    global s
    assert s.count(a)>=1,a
    s=s.replace(a,b,n)
r('MODULE Ticket -','MODULE TicketDoctor -')
r('    StrictBase,  \\*','    Born,        \\* the door may create the ticket already approved\n    Mode,        \\* machine retry: "guarded", "unguarded", or "launder" (reuses Approve)\n    StrictBase,  \\*')
r('    breach      \\* ghost','    nMachine,   \\* machine retries used\n    breach      \\* ghost')
# every action leaves nMachine alone except MachineRetry
s=s.replace('breach>>','breach, nMachine>>').replace('mrec>>','mrec, nMachine>>')
i=s.index('(* ---------------------------- helpers'); h,t=s[:i],s[i:]
h=h.replace('    /\\ mrec = NoRec\n','    /\\ mrec = NoRec /\\ nMachine = 0\n')
s=h+t
r('''Init ==
    /\\ phase = "idle" /\\ job = "none" /\\ jobFresh = FALSE
    /\\ approved = FALSE /\\ specOk = FALSE
''','''Init ==
    /\\ \\/ /\\ phase = "idle" /\\ job = "none" /\\ jobFresh = FALSE
          /\\ approved = FALSE /\\ specOk = FALSE
       \\/ /\\ Born /\\ phase = "build" /\\ job = "build" /\\ jobFresh = TRUE
          /\\ approved = TRUE /\\ specOk = TRUE
''')
r('Edit ==\n','''\\* The machine approves a parked ticket once more after its fix merged.
MachineRetry ==
    /\\ phase = "parked" /\\ nMachine = 0 /\\ nMachine' = 1
    /\\ (Mode = "guarded") => (Current /\\ ~halted)
    /\\ IF Mode = "launder" THEN approved' = TRUE /\\ specOk' = TRUE
                           ELSE UNCHANGED <<approved, specOk>>
    /\\ work' = 0 /\\ envs' = 0 /\\ revOk' = FALSE
    /\\ StartJob("build")
    /\\ IF pr = "closed"
       THEN /\\ pr' = "none" /\\ ci' = "none" /\\ ciRetried' = FALSE
            /\\ upToDate' = TRUE /\\ ownerLane' = FALSE /\\ ownerOk' = FALSE
            /\\ pinned' = FALSE
       ELSE UNCHANGED <<env, pinned>>
    /\\ UNCHANGED <<cnt, revAt, halted, mrec, breach>>

Edit ==
''')
r('    \\/ Approve \\/ Edit','    \\/ Approve \\/ MachineRetry \\/ Edit')
open('TicketDoctor.tla','w').write(s)
base=open(sys.argv[2]).read()
small=lambda b:re.sub(r'(Max(?:Push|Advance|Close|Red|Revoke)) = \d',r'\1 = 0',b)
def w(n,exp,mode,b,born='TRUE'):
    b=b.replace('    StrictBase',f'    Born = {born}\n    Mode = "{mode}"\n    StrictBase',1)
    b=re.sub(r'^\\\* expect: .*',lambda m:'\\* expect: '+exp,b,count=1)
    if exp.startswith('violates'): b=b[:b.index('INVARIANTS')]+'INVARIANT WorkNeedsApproval\n'
    open(n+'.cfg','w').write(b)
one=base.replace('MaxApprove = 2','MaxApprove = 1')
w('TicketDoctor','pass','guarded',one)
w('TicketDoctor.unguarded','violates WorkNeedsApproval','unguarded',one)
w('TicketDoctor.launder','pass','launder',one)
