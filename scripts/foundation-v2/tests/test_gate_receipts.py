"""Deliberately fabricated *checker-only* receipt fixture, created in TemporaryDirectory per test.
Never serves as a product row, never runs product software or admits a human decision."""
import sys,tempfile,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from verify_gates import *
MAN=Path(os.environ['CANVAS_V2_MANUAL'])
class GateReceipt(unittest.TestCase):
 def setUp(self):
  self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup);self.r=Path(self.temp.name).resolve()
  git(self.r,'init','-q');git(self.r,'config','user.name','fixture');git(self.r,'config','user.email','fixture@invalid')
  (self.r/'.gitignore').write_text('qa/\n');(self.r/'scripts').mkdir();(self.r/'scripts/verification-plan.cjs').write_text("module.exports={steps:[{script:'required-one'},{script:'required-two'}]}")
  git(self.r,'add','.');git(self.r,'commit','-qm','checker fixture only')
  q=self.q=self.r/'qa'/('protocol-'+'f'*32);c=q/'checks';c.mkdir(parents=True)
  tested=tests_for(MAN);hd=snapshot(self.r)
  cmds={stage+'-'+key:['pnpm','run',label] for stage in ['before','candidate'] for key,label in zip(['specs','log','access','parity'],['verify:specs','verify:logging','verify:agent-access','guard:agent-parity'])}
  cmds.update({k:['pnpm','run',v] for k,v in [('contract','test:contract'),('lint','lint'),('types','typecheck'),('qa-build','build:qa'),('desktop-adoption','acceptance:agent-flow-context-adoption'),('desktop-composite','acceptance:agent-composite-remediation'),('desktop-legacy','acceptance:agent-composite-legacy-runtime'),('desktop-graph','test:agent-flow-end-to-end-graph'),('full','verify')]})
  cmds.update({'work-diff':['git','diff','--check'],'index-diff':['git','diff','--cached','--check']})
  self.rep=q/'baseline-aaaaaaaa.vitest.json';self.write(self.rep,{'success':True,'numTotalTests':57,'numPassedTests':57,'numFailedTests':0,'numPendingTests':0,'numTodoTests':0,'testResults':[{'name':str(self.r/i),'status':'passed','assertionResults':[{'fullName':'checker only','status':'passed'}]} for i in tested]})
  cmds['baseline']=['node','scripts/run-vitest.cjs','run','--maxWorkers=1','--minWorkers=1',*tested,'--reporter=default','--reporter=json','--outputFile.json='+str(self.rep)]
  self.full=self.r/'qa/verification/run-synthetic'
  self.full.mkdir(parents=True);(self.full/'verify.log').write_text('SYNTHETIC ONLY')
  self.write(self.full/'status.json',{'status':'passed','exitCode':0,'finishedAt':'2026-01-01T00:00:01Z'})
  self.write(self.full/'checks.json',{'planned':2,'qaEdition':'personal','productionEdition':'default','results':[{'script':k,'status':'passed','code':0} for k in ['required-one','required-two']]})
  self.write(q/'qa-build-files.json',[{'path':p,'hash':'e'*64} for p in ['main/index.js','main/local-agent.js','main/agent-flow-desktop.js','preload/index.js','renderer/index.html']])
  for k,cmd in cmds.items():
   run=k+'-aaaaaaaa';log=c/(run+'.log'); log.write_text('Verification evidence: '+str(self.full) if k=='full' else 'synthetic only')
   self.write(c/(run+'.json'),dict(label=k,run=run,program=cmd[0],arguments=cmd[1:],result='passed',reason='',exitCode=0,manual=MANUAL.upper(),start=hd,end=hd,startedUtc='2026-01-01T00:00:00Z',finishedUtc='2026-01-01T00:00:02Z',log=str(log),testReport=str(self.rep) if k=='baseline' else None))
 def write(self,p,data):p.write_text(json.dumps(data,ensure_ascii=False))
 def check(self):return validate_records(self.r,MAN,self.q)
 def mutate(self,p,**values):self.write(p,{**readjson(p),**values})
 def test_complete_checker_fixture_and_omitted_desktop(self):
  self.assertTrue(self.check()['structuralOnly']);(self.q/'checks/desktop-legacy-aaaaaaaa.json').unlink()
  with self.assertRaisesRegex(ValueError,'missing required'):self.check()
 def test_stale_full_report_and_skipped_steps(self):
  p=self.full/'status.json';self.mutate(p,finishedAt='2025-01-01T00:00:01Z')
  with self.assertRaisesRegex(ValueError,'stale'):self.check()
  self.mutate(p,finishedAt='2026-01-01T00:00:01Z');p=self.full/'checks.json';v=readjson(p);v['results'][1]['status']='skipped';self.write(p,v)
  with self.assertRaisesRegex(ValueError,'omitted/reordered/failed'):self.check()
 def test_missing_file_and_filtered_collection(self):
  p=self.q/'checks/baseline-aaaaaaaa.json';r=readjson(p);self.mutate(p,arguments=r['arguments'][:-1]+['--passWithNoTests'])
  with self.assertRaisesRegex(ValueError,'restricted/foreign'):self.check()
  self.write(p,r);v=readjson(self.rep);v['testResults'].pop();self.write(self.rep,v)
  with self.assertRaisesRegex(ValueError,'filtered/duplicated'):self.check()
 def test_foreign_candidate_and_missing_qa_contents(self):
  p=self.q/'checks/qa-build-aaaaaaaa.json';r=readjson(p);self.mutate(p,end={**r['end'],'id':'other'})
  with self.assertRaisesRegex(ValueError,'mixed candidate'):self.check()
  self.write(p,r);p=self.q/'qa-build-files.json';v=readjson(p);self.write(p,v[:-1])
  with self.assertRaisesRegex(ValueError,'missing QA'):self.check()
 def test_duplicate_and_negative_exit(self):
  p=self.q/'checks/contract-aaaaaaaa.json';r=readjson(p);self.mutate(p,exitCode=1)
  with self.assertRaisesRegex(ValueError,'not verified'):self.check()
  self.write(p,r);self.write(self.q/'checks/contract-bbbbbbbb.json',{**r,'run':'contract-bbbbbbbb'})
  with self.assertRaisesRegex(ValueError,'duplicate|log'):self.check()
if __name__=='__main__':unittest.main(verbosity=2)
