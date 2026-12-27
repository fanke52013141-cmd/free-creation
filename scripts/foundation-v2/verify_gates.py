"""Fail-closed companion to §12.4. A PASS by this tool is structure only; qualifying
desktop screenshots/operation traces must still be independently reviewed per §14."""
from foundation_evidence import *
def readjson(p):return json.loads(Path(p).read_text(encoding='utf-8-sig'))
def owned(root,p):
    path=Path(p)
    rel=path.relative_to(root) if path.is_absolute() else path
    return contained(root,str(rel))
def before_launch():
    require(not any(os.getenv(k) for k in ['CANVAS_AGENT_DESKTOP_BUILD_DIR','CANVAS_LOCAL_AGENT_INSTALL_ROOT']),'wrong build root')
def tests_for(manual):
    text=Path(manual).read_text(encoding='utf-8-sig')
    block=re.search(r"(?ms)^\$groups = \[ordered\]@\{\n(.*?)^\}",text)[1]
    return sorted(set('test/'+x+'.test.ts' for s in re.findall(r"(?m)^  [RIOHVNFG] = '([^']+)'$",block) for x in s.split()))
def verify_report(repo,report,tests):
    res=report['testResults'];expected={(repo/p).resolve() for p in tests}
    require(report['success'] is True and len(tests)==len(expected) and tests,'collection')
    require(len(res)==len(expected) and {(repo/s['name']).resolve() for s in res}==expected,'filtered/duplicated test files')
    count=0
    for s in res:
        require(s['status']=='passed' and s['assertionResults'],'empty or bad suite')
        for a in s['assertionResults']:
            require(a.get('status')=='passed' and a.get('fullName','').strip(),'failed/skipped/unnamed assertion');count+=1
    require(report['numTotalTests']==report['numPassedTests']==count>0 and all(report.get(k)==0 for k in ('numPendingTests','numTodoTests','numFailedTests')),'test counts/skipped')
def validate_records(repo,manual,qa):
    before_launch()
    qa=qa.resolve();repo=repo.resolve();stamp=snapshot(repo)
    require(qa.parent==repo/'qa' and re.fullmatch('protocol-[0-9a-f]{32}',qa.name),'foreign QA root')
    require(sha(Path(manual).read_bytes())==MANUAL,'foreign manual')
    tests=tests_for(manual);require(len(tests)==57,'baseline test selection')
    commands={stage+'-'+label:['pnpm','run',script] for stage in ['before','candidate'] for label,script in zip(['specs','log','access','parity'],['verify:specs','verify:logging','verify:agent-access','guard:agent-parity'])}
    commands.update({k:['pnpm','run',v] for k,v in [('contract','test:contract'),('lint','lint'),('types','typecheck'),('qa-build','build:qa'),('desktop-adoption','acceptance:agent-flow-context-adoption'),('desktop-composite','acceptance:agent-composite-remediation'),('desktop-legacy','acceptance:agent-composite-legacy-runtime'),('desktop-graph','test:agent-flow-end-to-end-graph'),('full','verify')]})
    commands.update({'work-diff':['git','diff','--check'],'index-diff':['git','diff','--cached','--check'],'baseline':[]})
    seen={};build=None
    for path in (qa/'checks').glob('*.json'):
        r=readjson(owned(qa,path));label=r['label'];run=r['run'];args=r['arguments']
        require(re.fullmatch(re.escape(label)+'-[a-f0-9]{8}',run) and path.stem==run and label not in seen,'duplicate/misnamed invocation')
        require(r.get('result')=='passed' and type(r['exitCode']) is int and r['exitCode']==0 and not r.get('reason'),'not verified gate')
        require(r['manual']==MANUAL.upper() and r['start']==r['end']==stamp and r.get('startedUtc') and r.get('finishedUtc') and r['startedUtc']<=r['finishedUtc'],'mixed candidate/period')
        log=owned(qa,r['log']);require(log==qa/'checks'/(run+'.log'),'wrong raw log')
        if label=='baseline':
            rep=owned(qa,r['testReport']);require(rep==qa/(run+'.vitest.json'),'foreign test report')
            expect=['scripts/run-vitest.cjs','run','--maxWorkers=1','--minWorkers=1']
            require(r['program']=='node' and args[:4]==expect and sorted(args[4:-3])==tests and args[-3:]==['--reporter=default','--reporter=json','--outputFile.json='+str(rep)],'restricted/foreign test invocation')
            verify_report(repo,readjson(rep),tests)
        elif label in commands:require([r['program'],*args]==commands[label],'unexpected command '+label)
        seen[label]=r
    require(set(commands)<=set(seen),'missing required gates: '+str(sorted(set(commands)-set(seen))))
    manifest=readjson(owned(qa,'qa-build-files.json')); files={}
    for row in manifest:
        name=row['path'].replace('\\','/');require(name not in files and re.fullmatch('[a-fA-F0-9]{64}',row['hash']),'build manifest');files[name]=row['hash']
    require({'main/index.js','main/local-agent.js','main/agent-flow-desktop.js','preload/index.js','renderer/index.html'}<=set(files),'missing QA build artifacts')
    # Original verify replaces QA build; do not compare to that later default build here.
    log=Path(seen['full']['log']).read_text(encoding='utf-8-sig')
    refs=re.findall(r'(?m)^Verification evidence:\s*(.+?)\s*$',log);require(len(refs)==1,'ambiguous full verification')
    root=Path(refs[0]);root=root if root.is_absolute() else repo/root
    require(root.parent==repo/'qa/verification' and re.fullmatch('run-[^/]+',root.name),'foreign run directory')
    status,summary=[readjson(owned(repo,root/t)) for t in ['status.json','checks.json']];owned(repo,root/'verify.log')
    require(status.get('status')=='passed' and status['exitCode']==0 and status.get('finishedAt'),'full gate failed')
    from datetime import datetime
    dt=lambda s:datetime.fromisoformat(s.replace('Z','+00:00'))
    require(dt(seen['full']['startedUtc'])<=dt(status['finishedAt'])<=dt(seen['full']['finishedUtc']),'stale full report')
    expected=json.loads(subprocess.check_output(['node','-p',"JSON.stringify(require('./scripts/verification-plan.cjs').steps.map(s=>s.script))"],cwd=repo))
    results=summary['results'];require(expected and summary['planned']==len(expected) and [s['script'] for s in results]==expected and all(s['status']=='passed' and s['code']==0 for s in results),'omitted/reordered/failed steps')
    require((summary['qaEdition'],summary['productionEdition'])==('personal','default'),'wrong application build')
    require(snapshot(repo)==stamp,'candidate changed during gate review')
    return {'structuralOnly':True,'records':len(seen),'requiredLabels':len(commands),'verificationSteps':len(expected)}
if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('repo',type=Path);p.add_argument('manual',type=Path);p.add_argument('qa',type=Path);a=p.parse_args()
    try:print(json.dumps(validate_records(a.repo,a.manual,a.qa)))
    except (ValueError,OSError,KeyError) as e:print(e,file=sys.stderr);sys.exit(1)
