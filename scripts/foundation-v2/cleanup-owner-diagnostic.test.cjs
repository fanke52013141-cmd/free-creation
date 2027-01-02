const A=require('node:assert/strict')
const m=require('./cleanup-owner-diagnostic.cjs')
const tag='LOCAL_AGENT_QA SECOND_OWNER_EXIT '
const line=tag+'code=1 signal=null reason=active-owner'
const hit='second desktop on same data store rejected before creating a window'
const receipt={status:'passed',checks:[hit],duplicateDesktop:{code:1,signal:null,reason:'active-owner'}}
let total=0;function check(label,fn){fn();total++}
check('positive',()=>A.equal(m.summarize(line,receipt,0,null).verified,true))
for(const [k,v] of Object.entries({
 missing:'',duplicate:line+'\n'+line+'\r\n',inline:'PREFIX '+line,suffix:line+' secret',badCode:tag+'code=9999999999 signal=null reason=active-owner',injectedReason:tag+'code=1 signal=null reason=foo',signal:tag+'code=1 signal=SIGDATA reason=active-owner'
}))check(k,()=>A.equal(m.readLine(v),null))
for(const [k,v] of Object.entries({mismatch:{...receipt,duplicateDesktop:{code:0,signal:null,reason:'active-owner'}},noCheck:{...receipt,checks:[]},failed:{...receipt,status:'failed'},cleanup:{...receipt,cleanupFailed:true},wrongPhase:{},extraPrivate:{status:'failed',error:'SENSITIVE-MARKER',duplicateDesktop:{code:0,signal:null,reason:'SENSITIVE-MARKER'}}})){
 check(k,()=>{const s=m.summarize(line,v,0,null);A.equal(s.verified,false);A.ok(!JSON.stringify(s).includes('SENSITIVE-MARKER'))})
}
for(const [k,c,sg] of [['nonzero',1,null],['signal',null,'SIGTERM'],['missing',null,null]])check(k,()=>A.equal(m.summarize(line,receipt,c,sg).verified,false))
for(const [c,sg,r] of [[0,null,'active-owner'],[3221225477,null,'unobserved'],[-1073741819,null,'unobserved'],[null,'SIGTERM','unobserved'],[1,null,'startup-error']]){
 check('valid failure facts',()=>{const sm=m.summarize(tag+'code='+c+' signal='+sg+' reason='+r,{...receipt,duplicateDesktop:{code:c,signal:sg,reason:r}},1,null);A.ok(sm.tuplesAgree);A.equal(sm.verified,false)})
}
check('normal cleanup',()=>A.equal(m.cleanupUncertain({stdout:'LOCAL_AGENT_QA START stage=report'},receipt),false))
check('wrapper error',()=>A.equal(m.cleanupUncertain({error:Error('private')},receipt),true))
check('missing report',()=>A.equal(m.cleanupUncertain({},null),true))
check('cleanup failed',()=>A.equal(m.cleanupUncertain({}, {...receipt,cleanupFailed:true}),true))
for(const failure of ['FORCED','CLEANUP_UNCONFIRMED'])check('guard cleanup not proven',()=>A.equal(m.cleanupUncertain({stdout:'LOCAL_AGENT_QA '+failure+' stage=cleanup-desktop elapsedMs=123'},receipt),true))
console.log(JSON.stringify({checks:total,fail:0}))
