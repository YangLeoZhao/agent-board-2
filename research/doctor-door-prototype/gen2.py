# writes the Doctor2*.cfg files
base=dict(K='2',KBreak='2',Cap='3',Need='2',OwnerOnly='TRUE',OneFix='TRUE',Repropose='FALSE',RetryOnce='TRUE',CapGuard='TRUE',PinApprove='TRUE',PinAct='TRUE',NeedCurrent='TRUE',ObeyBreaker='TRUE',ObeyKill='TRUE',ObeySystemic='TRUE',Days='FALSE')
INV='TypeOK NoFixOfFix CapHolds OneFixPerPark MachineRetryOnce WorkIsApproved BoundedMachineWork NoStaleAct PerApproval FailedFixStops NoSilentLoss NoApprovalWithoutChecks BreakerHolds ClosedMeansClosed SystemicHolds BreakerTrips'.split()
DINV=[i for i in INV if i!='BoundedMachineWork']
LIVE=['CheckersOnlyVeto','MachineStops','Quiesces','Rests']
F='FALSE';T='TRUE'
def c(name,exp,spec,n,over,inv=(),prop=(),sym=False,extra=''):
    k=dict(base,**over)
    s=f'\\* expect: {exp}\n\\* TLC checks deadlock by default; a factory at rest is one, so it is off.\nCHECK_DEADLOCK FALSE\nSPECIFICATION {spec}\nCONSTANTS\n    Tickets = {{{", ".join("t%d"%i for i in range(1,n+1))}}}\n'
    s+=''.join(f'    {a} = {b}\n' for a,b in k.items())+'    None = None\n'+extra
    if sym: s+='SYMMETRY Symm\n'
    if inv: s+='INVARIANTS\n'+''.join(f'    {i}\n' for i in inv)
    if prop: s+='PROPERTIES\n'+''.join(f'    {i}\n' for i in prop)
    open(name+'.cfg','w').write(s)
def neg(x,inv,n=4,**o): c('Doctor2.'+x,'violates '+inv,'SafeSpec',n,o,[inv],sym=True)
def negt(x,p,spec,n=3,**o): c('Doctor2.'+x,'violates-temporal '+p,spec,n,o,(),[p])
c('Doctor2','pass','SafeSpec',4,{},INV,sym=True)
c('Doctor2.five','pass','SafeSpec',5,dict(Cap='2'),INV,sym=True)
c('Doctor2.live','pass','Spec',3,dict(Cap='2'),INV,LIVE)
c('Doctor2.nofair','pass','SafeSpec',3,dict(Cap='2'),(),['MachineStops'])
c('Doctor2.days','pass','Spec',3,dict(Cap='1',Days=T),DINV,LIVE)
c('Doctor2.days4','pass','SafeSpec',4,dict(Cap='2',Days=T),DINV,sym=True)
# the five controls asked for
neg('fewpasses','NoApprovalWithoutChecks',Need='1')
neg('noapprovepin','NoStaleAct',PinApprove=F)
neg('nobreaker','BreakerHolds',ObeyBreaker=F)
neg('nosystemic','SystemicHolds',ObeySystemic=F)
neg('repropose','OneFixPerPark',Repropose=T)
# others
neg('nokill','ClosedMeansClosed',ObeyKill=F)
neg('noactpin','NoStaleAct',PinAct=F)
neg('noorigin','NoFixOfFix',OwnerOnly=F)
neg('norecord','MachineRetryOnce',n=5,RetryOnce=F)
neg('nocap','CapHolds',Cap='1',CapGuard=F)
neg('nocurrent','WorkIsApproved',NeedCurrent=F)
negt('norecord-days','MachineStops','SafeSpec',Cap='1',RetryOnce=F,Days=T)
negt('weak','Quiesces','SpecWeak',Cap='2')
negt('notimeout','Quiesces','SpecNoTimeout',Cap='2')
neg('reach-tripped','NeverTripped')
neg('reach-heldretry','NeverHeldRetry')
neg('reach-vetoed','NeverVetoed')
neg('reach-three','NeverThree')
def st(n,exp,m,k,a,inv): c(n,exp,'SSpec',5,dict(Cap='4'),inv,extra=f'    MaxMach = {m}\n    MaxCheck = {k}\n    MaxAll = {a}\n')
st('Doctor2Steps','pass',6,4,14,['MachBound','CheckBound','AllBound'])
st('Doctor2Steps.mach5','violates MachBound',5,4,14,['MachBound'])
st('Doctor2Steps.all13','violates AllBound',6,4,13,['AllBound'])
