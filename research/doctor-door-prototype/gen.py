# writes the .cfg files: name -> (expect, spec, ids, overrides, checks)
P='{"working", "landed", "parked"}'
base=dict(Cap='2',Blocks=P,Pinned='TRUE',OwnerOnly='TRUE',OneFix='TRUE',RetryOnce='TRUE',CapGuard='TRUE',Days='FALSE')
SIX=['TypeOK','NoFixOfFix','CapHolds','OneFixPerPark','MachineRetryOnce','WorkIsApproved','BoundedMachineWork']
MORE=['NoStaleAct','PerApproval','FailedFixStops','NoSilentLoss']
LIVE=['MachineStops','Quiesces','Rests']
F='FALSE'
C={}
def c(name,exp,spec,n,over,inv=(),prop=(),sym=False,extra=''):
    C[name]=1
    k=dict(base,**over)
    s=f'\\* expect: {exp}\nSPECIFICATION {spec}\nCONSTANTS\n    Tickets = {{{", ".join("t%d"%i for i in range(1,n+1))}}}\n'
    s+=''.join(f'    {a} = {b}\n' for a,b in k.items())+'    None = None\n'+extra
    if sym: s+='SYMMETRY Symm\n'
    if inv: s+='INVARIANTS\n'+''.join(f'    {i}\n' for i in inv)
    if prop: s+='PROPERTIES\n'+''.join(f'    {i}\n' for i in prop)
    open(name+'.cfg','w').write(s)
def neg(name,inv,n=5,spec='SafeSpec',**o): c(name,'violates '+inv,spec,n,o,[inv])
def negt(name,p,spec,n=4,**o): c(name,'violates-temporal '+p,spec,n,o,(),[p])
c('Doctor','pass','SafeSpec',5,{},SIX+MORE,sym=True)
c('Doctor.live','pass','Spec',4,{},SIX+MORE,LIVE)
c('Doctor.nofair','pass','SafeSpec',4,{},(),['MachineStops'])
c('Doctor.days','pass','Spec',4,dict(Days='TRUE'),[i for i in SIX if i!='BoundedMachineWork']+MORE,LIVE)
L=dict(Blocks='{}',Pinned=F)
c('Doctor.literal','pass','SafeSpec',5,L,[i for i in SIX if i!='OneFixPerPark']+['PerApproval'],sym=True)
neg('Doctor.literal-twolive','OneFixPerPark',**L)
neg('Doctor.literal-stale','NoStaleAct',**L)
neg('Doctor.blockworking','OneFixPerPark',Blocks='{"working"}')
neg('Doctor.noorigin','NoFixOfFix',OwnerOnly=F)
neg('Doctor.noorigin-work','WorkIsApproved',OwnerOnly=F)
neg('Doctor.nofixed','OneFixPerPark',OneFix=F)
neg('Doctor.norecord','MachineRetryOnce',RetryOnce=F)
negt('Doctor.norecord-days','MachineStops','SafeSpec',RetryOnce=F,Days='TRUE')
neg('Doctor.nocap','CapHolds',CapGuard=F)
neg('Doctor.nocap-work','BoundedMachineWork',CapGuard=F,Cap='1')
neg('Doctor.days-work','BoundedMachineWork',Days='TRUE',Cap='1')
negt('Doctor.nomachine','Quiesces','SpecNoMachine')
negt('Doctor.nosettle','Rests','SpecNoSettle')
neg('Doctor.reach-spent','NeverRetrySpent')
neg('Doctor.reach-replaced','NeverReplaced')
neg('Doctor.reach-three','NeverThree')
def st(n,exp,m,a,inv): c(n,exp,'SSpec',5,dict(Cap='4'),inv,extra=f'    MaxMach = {m}\n    MaxAll = {a}\n')
st('DoctorSteps','pass',4,8,['MachBound','AllBound'])
st('DoctorSteps.mach3','violates MachBound',3,8,['MachBound'])
st('DoctorSteps.all7','violates AllBound',4,7,['AllBound'])
