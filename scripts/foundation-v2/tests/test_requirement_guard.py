import os,pathlib,sys,tempfile,unittest
from unittest import mock
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]))
from foundation_evidence import *
from verify_gates import before_launch,verify_report,tests_for
manual=Path(os.environ['CANVAS_V2_MANUAL'])
class Guard(unittest.TestCase):
 def setUp(self):
  self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup);self.q=Path(self.temp.name);self.sheet=self.q/'sheet.csv'
  self.rows=matrix(manual,'c'*64)
  self.report={'success':True,'numTotalTests':1,'numPassedTests':1,'numFailedTests':0,'numPendingTests':0,'numTodoTests':0,'testResults':[{'name':'test/t.test.ts','status':'passed','assertionResults':[{'fullName':'works','status':'passed'}]}]}
 def check(self,rows,partial=False):
  self.sheet.unlink(missing_ok=True);write(self.sheet,rows);return validate(manual,'c'*64,self.sheet,partial)
 def test_independent_matrix_matches_all_original_immutable_cells(self):
  orig=load(Path(os.environ['CANVAS_V2_ORIGINAL_CSV']));self.assertEqual([[r[k] for k in FIELDS[:6]] for r in self.rows],[[r[k] for k in FIELDS[:6]] for r in orig]);self.assertEqual(len(tests_for(manual)),57)
 def test_blank_matrix_cannot_sign_off(self):
  with self.assertRaisesRegex(ValueError,'418'):self.check(self.rows)
 def test_wrong_manual_rejected_before_interpretation(self):
  f=self.q/'m';f.write_text('different');self.assertRaisesRegex(ValueError,'manual',matrix,f,'c'*64)
 def test_candidate_and_definition_bound(self):
  for f in ['候选','手册摘要','预期','操作']:
   r=[dict(self.rows[0],**{f:'different'}),*self.rows[1:]]
   with self.subTest(f=f),self.assertRaisesRegex(ValueError,'mismatch'):self.check(r,True)
 def test_missing_repeated_replaced_channel(self):
  m=self.rows
  for rows in [m[1:],m+[m[0]],[dict(m[0],编号='H99'),*m[1:]],[r for r in m if r['编号']!='E7'],[r for r in m if not(r['编号']=='H01' and r['入口']=='MCP')]]:
   with self.assertRaisesRegex(ValueError,'case/entry/scenario'):self.check(rows,True)
 def test_pass_requires_leaf_evidence_excluding_directory_empty_self_and_links(self):
  f=self.q/'e';f.write_text('fixture');(self.q/'empty').touch();(self.q/'dir').mkdir();os.symlink(f,self.q/'symlink')
  good={**self.rows[0],**{k:'CONTROL' for k in FIELDS[7:12]},'结论':'通过','证据路径':'e'}
  rows=[good,*self.rows[1:]];self.assertEqual(self.check(rows,True)['通过'],1)
  for name in ['empty','dir','sheet.csv','symlink','/tmp/escape','../outside',r'C:\a',r'\\server\test','absent']:
   with self.subTest(name=name),self.assertRaises((ValueError,OSError)):self.check([dict(good,证据路径=name),*rows[1:]],True)
 def test_no_skips_or_placeholders_as_passes(self):
  for v in ['跳过','SKIP','unknown']:
   with self.assertRaisesRegex(ValueError,'verdict'):self.check([dict(self.rows[0],结论=v),*self.rows[1:]],True)
  with self.assertRaisesRegex(ValueError,'incomplete'):self.check([dict(self.rows[0],结论='通过',实际及次数='跳过'),*self.rows[1:]],True)
 def test_wrong_build_root_before_launch(self):
  for n in ['CANVAS_AGENT_DESKTOP_BUILD_DIR','CANVAS_LOCAL_AGENT_INSTALL_ROOT']:
   with mock.patch.dict(os.environ,{n:'foreign'}),self.assertRaisesRegex(ValueError,'build root'):before_launch()
 def test_reject_filtered_file_collection_report_and_skipped_assertions(self):
  verify_report(self.q,self.report,['test/t.test.ts'])
  with self.assertRaises(ValueError):verify_report(self.q,self.report,['test/t.test.ts','test/omitted.test.ts'])
  self.report['testResults'][0]['assertionResults'][0]['status']='skipped'
  with self.assertRaises(ValueError):verify_report(self.q,self.report,['test/t.test.ts'])
 def test_tree_candidate_detects_index_work_and_untracked(self):
  p=self.q/'repo';p.mkdir();git(p,'init','-q');git(p,'config','user.name','Fixture');git(p,'config','user.email','fixture@invalid');(p/'a').write_text('one');git(p,'add','a');git(p,'commit','-qm','fixture')
  clean=snapshot(p);(p/'a').write_text('two');modified=snapshot(p);git(p,'add','a');staged=snapshot(p);(p/'new').write_text('x');untracked=snapshot(p)
  self.assertEqual(len({s['id'] for s in (clean,modified,staged,untracked)}),4)
if __name__=='__main__':unittest.main(verbosity=2)
