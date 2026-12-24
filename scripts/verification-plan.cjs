/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const { spawnSync } = require('node:child_process')
const { mkdirSync, mkdtempSync, writeFileSync } = require('node:fs')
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
  const { results, exitCode } = runPlan((script) => {
    const env = { ...process.env, CANVAS_QA_OUTPUT_ROOT: evidence }
    if (script === 'build:production') {
      delete env.CANVAS_OWNER
      delete env.CANVAS_DISTRIBUTION
    }
    process.stdout.write('\nCHECK ' + script + '\n')
    const child = spawnSync(process.execPath, [manager, 'run', script], {
      env, stdio: 'inherit', windowsHide: true
    })
    return child.status ?? 1
  }, (results) => {
    const last = results.at(-1)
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
