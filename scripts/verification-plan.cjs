/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const { spawnSync } = require('node:child_process')
const { mkdirSync, mkdtempSync, writeFileSync, openSync, closeSync, readFileSync } = require('node:fs')
const { join, resolve } = require('node:path')

// Never let one failing family (for example, a stale spec) silently remove
// coverage for another. Only the explicitly dependent desktop gates may block.
const independent = [
  'lint',
  'typecheck',
  'typecheck:model',
  'test',
  'test:model',
  'verify:specs',
  'guard:agent-parity',
  'test:optimization-ui'
]
const desktop = [
  'verify:acceptance:fast',
  'test:local-agent-access',
  'test:skill-agent-electron',
  'test:pi-capabilities-electron',
  'test:diagnostics-window-close',
  'test:agent-flow-assets',
  'test:agent-flow-commands',
  // Real GUI/CLI/MCP context-budget correction and exact human adoption.
  'acceptance:agent-flow-context-adoption',
  'test:agent-flow-desktop',
  'test:agent-flow-collaboration',
  'test:agent-flow-coordination',
  'test:agent-flow-hum07-pause',
  'test:agent-flow-capability-graph',
  'test:agent-flow-human-task-graph',
  'test:agent-flow-parallel-graph',
  'test:agent-flow-review-graph',
  'test:agent-flow-collab-graph',
  'test:agent-flow-media-review-graph',
  'test:agent-flow-end-to-end-graph',
  'test:agent-flow-overview-visual',
  'test:agent-flow-builder',
  'test:agent-flow-builder-parallel',
  'test:agent-flow-review',
  'test:agent-flow-rework',
  'test:agent-flow-recovery',
  'test:agent-flow-video',
  'test:agent-flow-video-first-frame',
  'test:agent-flow-video-first-last-frame',
  'test:agent-flow-video-reference',
  'test:agent-flow-video-motion-reference',
  'test:agent-flow-media-transfer',
  'test:agent-flow-video-audio-reference',
  'test:agent-flow-video-review',
  'test:agent-flow-media-review',
  'test:agent-flow-video-rework',
  'test:agent-flow-parallel-media',
  'test:agent-flow-parallel-review',
  'test:agent-flow-parallel-queue',
  'test:agent-flow-cmd08-gate',
  'test:agent-flow-cmd08-unknown-footer',
  'test:agent-flow-panel-churn',
  'test:agent-flow-video-multi-reference',
  'test:r09-local-reliability',
  'test:agent-close-conflict'
]
const steps = [
  ...independent.map((script) => ({ script })),
  { script: 'build:qa' },
  ...desktop.map((script) => ({ script, needs: 'build:qa' })),
  // Rebuild a clean, default-edition release *after* the QA entry points.
  { script: 'build:production' }
]

function runPlan(run, record = () => {}) {
  const results = []
  for (const { script, needs } of steps) {
    const start = Date.now()
    const blocked = needs && !results.some((r) => r.script === needs && r.status === 'passed')
    let code = null
    if (!blocked) {
      try {
        code = run(script)
      } catch {
        code = 1
      }
    }
    const status = blocked ? 'blocked' : code === 0 ? 'passed' : 'failed'
    const item = { script, status, code, elapsedMs: Date.now() - start }
    if (blocked) item.blockedBy = needs
    results.push(item)
    record(results)
  }
  return { results, exitCode: results.every((r) => r.status === 'passed') ? 0 : 1 }
}

function main() {
  const manager = process.env.npm_execpath
  if (!manager) throw new Error('Run via pnpm run verify:checks')
  const root = resolve('qa/verification')
  mkdirSync(root, { recursive: true })
  const evidence = process.env.CANVAS_QA_OUTPUT_ROOT || mkdtempSync(join(root, 'run-'))
  mkdirSync(evidence, { recursive: true })
  const qaEdition = process.env.CANVAS_OWNER === '1' ? 'personal'
    : process.env.CANVAS_DISTRIBUTION === '1' ? 'distribution' : 'default'
  // Only the Windows outer driver enables this for its real full gate. Do not
  // inherit it into nested test programs or alter the normal verification plan.
  const audit = process.env.CANVAS_V2_CAPTURE_FULL === '1'
  const diag = audit ? require('./foundation-v2/full-diagnostics.cjs') : null
  const sha=process.env.GITHUB_SHA
  const diagnostic = audit ? diag.diagnosticSource(process.cwd(),sha) : null
  let drift = false
  const stage = new Map()
  const { results, exitCode } = runPlan((script) => {
    const env = { ...process.env, CANVAS_QA_OUTPUT_ROOT: evidence }
    delete env.CANVAS_V2_CAPTURE_FULL
    if(audit && drift) return 1 // never run a new gate on the contaminated checkout
    if (script === 'build:production') {
      delete env.CANVAS_OWNER
      delete env.CANVAS_DISTRIBUTION
    }
    process.stdout.write('\nCHECK ' + script + '\n')
    const args=[manager,'run',script]
    if(!audit) return spawnSync(process.execPath,args,{env,stdio:'inherit',windowsHide:true}).status ?? 1
    const before=diag.workState(process.cwd(),sha,diagnostic.files)
    const state={before, attempted:false}
    stage.set(script,state)
    if(!before.matches){drift=true;return 1}
    const log=join(evidence,'private-step-'+script.replaceAll(':','-')+'.log')
    const json=join(evidence,'private-full.vitest.json')
    if(script==='test') args.push('--reporter=default','--reporter=json','--outputFile.json='+json)
    const fd=openSync(log,'wx')
    let child
    try {
      state.attempted=true
      child=spawnSync(process.execPath,args,{env,stdio:['inherit',fd,fd],windowsHide:true})
    } finally {closeSync(fd)}
    const raw=readFileSync(log,'utf8')
    process.stdout.write(raw)
    state.after=diag.workState(process.cwd(),sha,diagnostic.files)
    drift=!state.after.matches
    state.diagnostics=diag.stepErrors(raw,diagnostic.files)
    if(child.status!==0) state.native=diag.nativeSteps(script,evidence,diagnostic.files)
    state.childExit=child.status
    return drift ? 1 : child.status ?? 1
  }, (results) => {
    const last = results.at(-1)
    if(audit) {
      last.transportEvidence=stage.get(last.script)??{attempted:false}
      if(drift && !last.transportEvidence.attempted) {
        last.status='blocked'; last.code=null;last.blockedBy='CANDIDATE_CHANGED'
      }
    }
    process.stdout.write('CHECK_RESULT ' + last.script + ': ' + last.status + '\n')
    writeFileSync(join(evidence, 'checks.json'), JSON.stringify({
      qaEdition, productionEdition: 'default', planned: steps.length, results
    }, null, 2))
  })
  const failures = results.filter((r) => r.status !== 'passed')
  console.log('VERIFICATION_SUMMARY', {
    passed: results.length - failures.length,
    failed: failures.filter((r) => r.status === 'failed').map((r) => r.script),
    blocked: failures.filter((r) => r.status === 'blocked').map((r) => r.script)
  })
  return exitCode
}
if (require.main === module) process.exitCode = main()
module.exports = { steps, runPlan }
