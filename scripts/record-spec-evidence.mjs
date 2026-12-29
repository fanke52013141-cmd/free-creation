/* eslint-disable @typescript-eslint/explicit-function-return-type -- executable evidence recorder */
// Run a real named Vitest suite against a committed, clean, isolated candidate.
// Do not stage generated receipts until the command finishes and candidate is checked again.
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const root = fileURLToPath(new URL('../', import.meta.url))
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
const specFile = process.argv[2]
if (!specFile || process.argv.length !== 3) throw new Error('usage: node scripts/record-spec-evidence.mjs <external-mapping-json>')
const mapping = JSON.parse(readFileSync(specFile, 'utf8'))
const inventory = JSON.parse(readFileSync(resolve(root,'docs/spec-inventory.json'),'utf8'))
if (git('status','--porcelain','--untracked-files=all')) throw new Error('必须从干净、已提交、隔离候选开始')
const sha = git('rev-parse','HEAD')
const tree = git('rev-parse','HEAD^{tree}')
const files = [...new Set(Object.values(mapping).flatMap((r) => r.tests.map((t) => t.path)))].sort()
if (!files.length || !files.every((f) => /^test\/.+\.test\.[cm]?[jt]sx?$/.test(f) && !f.includes('..') && existsSync(resolve(root,f)))) throw new Error('必须提供实际测试路径')
for (const [path,row] of Object.entries(mapping)) {
  if (!/^(?:[^/]+\.md|docs\/.+\.md)$/.test(path) || path.includes('..') || !existsSync(resolve(root,path)) || !row.tests.length ||
      !['unimplemented','partial','implemented'].includes(row.implementation) || !Array.isArray(row.gaps)) throw new Error('规范与映射记录无效：'+path)
}
const temp = mkdtempSync(join(tmpdir(),'fc-spec-evidence-'))
const report = join(temp,'vitest.json')
const args = ['scripts/run-vitest.cjs','run','--maxWorkers=1','--minWorkers=1','--reporter=json','--outputFile='+report,...files]
const startedAt = new Date().toISOString()
const result = spawnSync(process.execPath,args,{cwd:root,stdio:'inherit',windowsHide:true,env:{...process.env,CANVAS_DATA_DIR:join(temp,'data')}})
const endedAt = new Date().toISOString()
const endHead = git('rev-parse','HEAD')
const endClean = !git('status','--porcelain','--untracked-files=all')
const raw = existsSync(report) ? readFileSync(report) : null
const reportSha256 = raw ? createHash('sha256').update(raw).digest('hex') : null
const record = {candidate:sha,sourceTree:tree,startHead:sha,endHead,startClean:true,endClean,startedAt,endedAt,command:['node',...args],testFiles:files,exitCode:result.status,reportSha256}
writeFileSync(join(temp,'receipt.json'),JSON.stringify(record,null,2)+'\n')
process.stdout.write('原始证据位置：'+temp+'\n')
if (result.status !== 0 || !endClean || endHead !== sha || !raw) throw new Error('命令失败/候选变更/报告缺失；保留原始证据，不写通过索引')
const j = JSON.parse(raw)
if (!j.success || j.numFailedTests !== 0 || j.numPendingTests !== 0 || j.numTodoTests !== 0) throw new Error('报告含失败或跳过')
for (const [path,row] of Object.entries(mapping)) for (const t of row.tests) {
  const suite = j.testResults.find((r) => r.name?.replaceAll('\\','/').endsWith('/'+t.path) || r.name === t.path)
  if (suite?.status !== 'passed' || !suite.assertionResults.some((a) => a.fullName === t.name && a.status === 'passed' && Number.isFinite(a.duration) && !a.failureMessages.length)) throw new Error(path+' 缺命名断言 '+t.name)
}
const stamp = sha.slice(0,12)+'-'+startedAt.replace(/[^0-9]/g,'')
const dir = 'docs/spec-evidence/'+stamp
mkdirSync(resolve(root,dir),{recursive:true})
// Raw JSON + command receipt stay in the isolated local evidence directory, never Git.
const projection = {
  kind:'canvasspec-named-assertion-projection@1', rawReportSha256:reportSha256,
  scope:'named assertions only, not full test output or a desktop/external/human claim',
  success:j.success, startTime:j.startTime, numTotalTests:j.numTotalTests,
  numPassedTests:j.numPassedTests, numFailedTests:j.numFailedTests,
  numPendingTests:j.numPendingTests, numTodoTests:j.numTodoTests,
  testResults:files.map((path)=>{
    const suite=j.testResults.find((r)=>r.name?.replaceAll('\\','/').endsWith('/'+path) || r.name===path)
    const selected = [...new Set(Object.values(mapping).flatMap((row)=>row.tests.filter((t)=>t.path===path).map((t)=>t.name)))]
    return { name:path,status:suite.status, assertionCount:suite.assertionResults.length,
      passedCount:suite.assertionResults.filter((a)=>a.status==='passed').length,
      assertionResults:selected.map((name)=>{
        const a=suite.assertionResults.find((r)=>r.fullName===name)
        return {fullName:a.fullName,status:a.status,duration:a.duration}
      })
    }
  })
}
const projectionBytes = JSON.stringify(projection,null,2)+'\n'
writeFileSync(resolve(root,dir,'named-assertions.json'),projectionBytes)
const receipt = dir+'/receipt.json'
const localReceiptSha256 = createHash('sha256').update(readFileSync(join(temp,'receipt.json'))).digest('hex')
writeFileSync(resolve(root,receipt),JSON.stringify({...record,
  rawReportSha256:reportSha256, localReceiptSha256, reportSha256:undefined,
  command:record.command.map((a)=>a.startsWith('--outputFile=')?'--outputFile=<isolated-report>':a),
  projection:dir+'/named-assertions.json',
  projectionSha256:createHash('sha256').update(projectionBytes).digest('hex')
},null,2)+'\n')
for(const [path,r] of Object.entries(mapping)) inventory.revisions[path]={implementation:r.implementation,verificationLayers:['unit'],tests:r.tests,gaps:r.gaps,receipt}
writeFileSync(resolve(root,'docs/spec-inventory.json'),JSON.stringify(inventory,null,2)+'\n')
process.stdout.write('已保存真实单元/同进程服务回执；其他层仍开放：'+receipt+'\n')
