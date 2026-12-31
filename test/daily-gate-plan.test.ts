import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { setImmediate as yieldIo } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'

// 源码级测试：只校验 daily-gate.cjs 的参数解析与计划生成，不启动任何真实命令、
// 不创建 qa/ 证据。真实门禁运行由 `node scripts/daily-gate.cjs --list` 与人工/调度执行。
// The real Git fixtures below use synchronous child processes. Yield a macrotask between
// cases so the worker can acknowledge Vitest runner messages on slow machines.
afterEach(async () => { await yieldIo() })

const require = createRequire(import.meta.url)
const {
  auditActions,
  parseIpcChannels,
  parseRegistryOperationIds
} = require('../scripts/audit-business-actions.cjs')
const {
  ACCEPTANCE_STEPS,
  STATIC_STEPS,
  buildPlan,
  formatPlan,
  main,
  missingScripts,
  parseArgs,
  relativeSummaryPath,
  summaryPath,
  timestampFor
} = require('../scripts/daily-gate.cjs')

interface GateStep {
  id: string
  phase: 'static' | 'acceptance'
  title: string
  script: string
  command: string
  timeoutMs: number
  env: Record<string, string> | null
}

const packageScripts = (): Record<string, string> =>
  JSON.parse(readFileSync(resolve('package.json'), 'utf8')).scripts

const planFor = (fast: boolean): GateStep[] => buildPlan({ fast }) as GateStep[]

function runNode(script: string, cwd: string, args: string[] = []): { status: number; output: string } {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
  return {
    status: result.status ?? 1,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`
  }
}

function writeFixture(root: string, relativePath: string, content: string): void {
  const target = join(root, relativePath)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
}

function fixtureGit(directory: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd: directory, encoding: 'utf8', windowsHide: true })
  if (result.status !== 0) throw new Error(result.stderr)
  return result.stdout.trim()
}

function runSpecGate(
  files: Record<string, string>,
  change?: (root: string) => void,
  args: string[] = []
): { status: number; output: string } {
  const directory = mkdtempSync(join(tmpdir(), 'canvas-spec-gate-'))
  try {
    const gate = join(directory, 'scripts', 'check-specs.mjs')
    mkdirSync(dirname(gate), { recursive: true })
    mkdirSync(join(directory, 'docs'), { recursive: true })
    copyFileSync(resolve('scripts/check-specs.mjs'), gate)
    copyFileSync(resolve('scripts/spec-source-fingerprint.mjs'), join(dirname(gate), 'spec-source-fingerprint.mjs'))
    if (!files['AGENTS.md']) writeFixture(directory, 'AGENTS.md', '# Fixture constitution\n')
    for (const extra of [
      'docs/NODE_COMPLIANCE_MATRIX.md',
      'docs/local-agent-access/65-AGENT-PARITY-IRON-RULE.md',
      'docs/local-agent-access/02-capability-matrix.md',
      'docs/local-agent-access/03-change-enforcement.md',
      'docs/local-agent-access/15-gui-cli-mcp-parity-plan.md',
      'docs/local-agent-access/16-node-action-coverage.md',
      'docs/canvas-agent-flow/05-node-coordination-standard.md'
    ]) {
      if (!files[extra]) writeFixture(directory, extra, '# Fixture\n\n> status: draft\n> last-verified: unverified\n')
    }
    for (const [relativePath, content] of Object.entries(files)) writeFixture(directory, relativePath, content)
    for (const entry of ['docs/ENGINEERING_GUIDE.md', 'docs/BACKLOG.md']) writeFixture(directory, entry, '# Navigation\n')
    writeFixture(directory, 'test/probe.test.ts', 'export {}\n')
    const rules = Array.from({ length: 8 }, (_, i) => ({
      id: 'EP-0' + (i + 1), ownerDoc: 'docs/entry.md', anchor: 'ep-0' + (i + 1),
      status: 'open', implementation: 'partial', scope: 'fixture', tests: ['test/probe.test.ts'],
      evidence: [], gaps: ['fixture not a product acceptance']
    }))
    writeFixture(directory, 'docs/entry.md', rules.map((r) => '## ' + r.id).join('\n'))
    writeFixture(directory, 'docs/protocol-trace.json', JSON.stringify({ rules }))
    fixtureGit(directory, 'init', '-q')
    fixtureGit(directory, 'add', '.')
    fixtureGit(directory, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid', 'commit', '-qm', 'fixture base')
    const sha = fixtureGit(directory, 'rev-parse', 'HEAD')
    // The production script has a pinned initial review; this isolated test has its own actual Git base.
    writeFileSync(gate, readFileSync(gate, 'utf8').replace(
      /const INITIAL_BASELINE = '[0-9a-f]{40}'/, "const INITIAL_BASELINE = '" + sha + "'"
    ))
    const legacy: Record<string, unknown> = {}
    for (const [path, body] of Object.entries(files)) {
      if (!/^(?:> )?status: active$/m.test(body)) continue
      const get = (name: string) => new RegExp('^(?:> )?' + name + ': (.+)$', 'm').exec(body)?.[1] ?? null
      legacy[path] = {
        bodySha256: createHash('sha256').update(body).digest('hex'),
        baselineCommit: get('baseline-commit'), verificationEvidence: get('verification-evidence'),
        lastVerified: get('last-verified'), implementation: 'partial', verificationLayers: [], gaps: ['fixture baseline']
      }
    }
    writeFixture(directory, 'docs/spec-inventory.json', JSON.stringify({ sourceCommit: sha, legacy, revisions: {}, migrations: {} }))
    fixtureGit(directory, 'add', '.')
    fixtureGit(directory, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid', 'commit', '-qm', 'fixture reviewed index')
    change?.(directory)
    return runNode(gate, directory, args)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

describe('每日门禁参数解析', () => {
  it('默认是完整模式，未指定 --list', () => {
    expect(parseArgs([])).toEqual({ fast: false, listOnly: false, help: false })
    expect(parseArgs(['--fast'])).toEqual({ fast: true, listOnly: false, help: false })
  })

  it('--list 与 --dry-run 等价，都只生成计划', () => {
    expect(parseArgs(['--list']).listOnly).toBe(true)
    expect(parseArgs(['--dry-run']).listOnly).toBe(true)
    expect(parseArgs(['--list']).listOnly).toBe(parseArgs(['--dry-run']).listOnly)
    expect(parseArgs(['--fast', '--dry-run'])).toEqual({
      fast: true,
      listOnly: true,
      help: false
    })
  })

  it('--help 单独生效', () => {
    expect(parseArgs(['--help']).help).toBe(true)
    expect(parseArgs(['-h']).help).toBe(true)
  })

  it('拒绝未知参数与位置参数，避免静默跑错范围', () => {
    for (const argv of [['--bogus'], ['full'], ['--list=1'], ['--fast=1'], ['--LIST']]) {
      expect(() => parseArgs(argv)).toThrow('DAILY_GATE_OPTIONS_INVALID')
    }
  })
})

describe('每日门禁计划生成', () => {
  it('--fast 只包含静态门禁四步', () => {
    expect(planFor(true).map((step) => step.id)).toEqual([
      'lint',
      'typecheck',
      'unit-tests',
      'contract-tests'
    ])
    expect(planFor(true).every((step) => step.phase === 'static')).toBe(true)
  })

  it('默认模式在静态门禁之后追加构建与真实窗口验收', () => {
    const plan = planFor(false)
    expect(plan.map((step) => step.id)).toEqual([
      'lint',
      'typecheck',
      'unit-tests',
      'contract-tests',
      'build',
      'acceptance'
    ])
    // 构建必须先于验收；静态门禁必须先于任何真实窗口步骤。
    const buildIndex = plan.findIndex((step) => step.id === 'build')
    const acceptanceIndex = plan.findIndex((step) => step.id === 'acceptance')
    expect(buildIndex).toBeLessThan(acceptanceIndex)
    expect(acceptanceIndex).toBe(plan.length - 1)
    expect(plan.slice(0, 4)).toEqual(planFor(true))
  })

  it('每步都复用 package.json 既有脚本，并带正整数超时', () => {
    const plan = planFor(false)
    for (const step of plan) {
      expect(step.command).toBe(`npm run ${step.script}`)
      expect(Number.isInteger(step.timeoutMs)).toBe(true)
      expect(step.timeoutMs).toBeGreaterThan(0)
      expect(step.timeoutMs).toBeLessThanOrEqual(180 * 60_000)
      expect(step.title.length).toBeGreaterThan(0)
    }
    // 验收用全批次入口，不用 --fast 子集。
    expect(plan.find((step) => step.id === 'acceptance')?.script).toBe('verify:acceptance')
  })

  it('只有构建步骤注入 CANVAS_OWNER=1，验收步骤不带额外环境变量', () => {
    const plan = planFor(false)
    const build = plan.find((step) => step.id === 'build')
    const acceptance = plan.find((step) => step.id === 'acceptance')
    expect(build?.env).toEqual({ CANVAS_OWNER: '1' })
    expect(acceptance?.env).toBeNull()
    expect(plan.filter((step) => step.env !== null).map((step) => step.id)).toEqual(['build'])
  })

  it('默认不包含真实付费模型脚本，也不传 --real-model', () => {
    for (const step of planFor(false)) {
      expect(step.script).not.toMatch(/^model:smoke/)
      expect(step.command).not.toMatch(/--real-model/)
    }
  })

  it('计划里每个脚本都真实存在于 package.json', () => {
    expect(missingScripts(planFor(false), packageScripts())).toEqual([])
  })

  it('缺失或空白的脚本会被逐个指出', () => {
    const plan = planFor(false)
    expect(missingScripts(plan, {})).toEqual(plan.map((step) => step.id))
    const partial = packageScripts()
    delete partial['verify:acceptance']
    expect(missingScripts(plan, partial)).toEqual(['acceptance'])
    const blank = { ...packageScripts(), build: '   ' }
    expect(missingScripts(plan, blank)).toEqual(['build'])
  })

  it('计划返回独立副本，调用方修改不会污染模块常量', () => {
    const snapshot = JSON.stringify(planFor(false))
    const mutable = planFor(false)
    mutable[0].id = 'mutated'
    mutable[4].env = { CANVAS_OWNER: '0' }
    expect(JSON.stringify(planFor(false))).toBe(snapshot)
    expect(STATIC_STEPS[0].id).toBe('lint')
    expect(ACCEPTANCE_STEPS[0].env).toEqual({ CANVAS_OWNER: '1' })
  })

  it('package.json 暴露 verify:daily 与 verify:daily:fast 两个入口', () => {
    const scripts = packageScripts()
    expect(scripts['verify:daily']).toBe('node scripts/daily-gate.cjs')
    expect(scripts['verify:daily:fast']).toBe('node scripts/daily-gate.cjs --fast')
  })
})

describe('每日门禁计划展示与证据路径', () => {
  it('按顺序打印步骤与命令，并标注模式', () => {
    const plan = planFor(false)
    const text = formatPlan(plan, { fast: false })
    expect(text.startsWith('DAILY_GATE_PLAN mode=full steps=6')).toBe(true)
    const positions = plan.map((step) => text.indexOf(`${step.id}: ${step.command}`))
    expect(positions.every((position) => position >= 0)).toBe(true)
    expect([...positions].sort((left, right) => left - right)).toEqual(positions)
    expect(text.indexOf('build: npm run build')).toBeLessThan(
      text.indexOf('acceptance: npm run verify:acceptance')
    )
  })

  it('--fast 的计划不列出真实窗口验收步骤', () => {
    const text = formatPlan(planFor(true), { fast: true })
    expect(text.startsWith('DAILY_GATE_PLAN mode=fast steps=4')).toBe(true)
    expect(text).not.toContain('verify:acceptance')
    expect(text).not.toContain('npm run build')
  })

  it('证据路径按时间戳落到 qa/daily-gate，且不受时区影响去重', () => {
    const date = new Date('2026-11-24T07:32:41.123Z')
    expect(timestampFor(date)).toBe('2026-11-24T07-32-41-123Z')
    expect(relativeSummaryPath(date)).toBe('qa/daily-gate/2026-11-24T07-32-41-123Z.json')
    expect(relativeSummaryPath(date)).toMatch(/^qa\/daily-gate\/[0-9A-Za-z-]+\.json$/)
    const absolute = summaryPath(date, 'C:\\repo\\source').replace(/\\/g, '/')
    expect(absolute.endsWith(relativeSummaryPath(date))).toBe(true)
    expect(relativeSummaryPath(date)).not.toBe(
      relativeSummaryPath(new Date('2026-11-24T07:32:41.124Z'))
    )
  })

  it('导出可编程入口但不在导入时执行任何计划', () => {
    expect(typeof main).toBe('function')
    expect(typeof buildPlan).toBe('function')
  })
})

describe('CI verify:checks 组合', () => {
  const scripts = packageScripts()
  const { steps, runPlan } = require('../scripts/verification-plan.cjs')
  const names = steps.map((step: { script: string }) => step.script) as string[]

  it('keeps every gate executable, without duplicate Agent or parallel checks', () => {
    expect(scripts['verify:checks']).toBe('node scripts/verification-plan.cjs')
    expect(names.length).toBe(new Set(names).size)
    expect(names.filter((name) => !scripts[name])).toEqual([])
    for (const name of [
      'guard:agent-parity', 'verify:acceptance:fast', 'acceptance:agent-flow-context-adoption',
      'test:agent-flow-parallel-media',
      'test:agent-flow-parallel-queue', 'test:agent-flow-parallel-review',
      'test:agent-flow-cmd08-gate', 'test:agent-flow-cmd08-unknown-footer',
      'test:agent-flow-panel-churn', 'test:agent-flow-hum07-pause', 'test:agent-close-conflict'
    ]) expect(names).toContain(name)
    expect(names).not.toContain('verify:agent-access')
    expect(names).not.toContain('verify:logging')
  })

  it('executes independent review exactly once even if unit tests and spec freshness failed', () => {
    const calls: string[] = []
    const { results, exitCode } = runPlan((script: string) => {
      calls.push(scripts[script])
      return script === 'test' || script === 'verify:specs' ? 1 : 0
    })
    expect(exitCode).toBe(1)
    expect(calls.filter((cmd) => cmd.endsWith(' --parallel-review'))).toHaveLength(1)
    expect(calls.filter((cmd) => cmd.endsWith(' --parallel-media'))).toHaveLength(1)
    expect(calls.filter((cmd) => cmd.includes(' --parallel-queue-media-forced-exit'))).toHaveLength(1)
    expect(results.at(-1)).toMatchObject({ script: 'build:production', status: 'passed' })
  })

  it('never runs a stale desktop build, still checks the release and returns failure', () => {
    const calls: string[] = []
    const { results, exitCode } = runPlan((script: string) => {
      calls.push(script)
      return script === 'build:qa' ? 1 : 0
    })
    expect(exitCode).toBe(1)
    expect(calls).not.toContain('test:agent-flow-parallel-review')
    expect(results).toContainEqual(expect.objectContaining({
      script: 'test:agent-flow-parallel-review', status: 'blocked', blockedBy: 'build:qa'
    }))
    expect(calls.at(-1)).toBe('build:production')
    expect(runPlan(() => 0).exitCode).toBe(0)
  })
})

describe('规范元数据门禁', () => {
  const spec = (status: string, verified: string) =>
    `# Fixture\n\n> status: ${status}\n> last-verified: ${verified}\n`

  it('active 规范 last-verified: unverified 必须失败', () => {
    const result = runSpecGate({ 'ACTIVE_SPEC.md': spec('active', 'unverified') })
    expect(result.status).toBe(1)
    expect(result.output).toContain('active 规范必须登记 last-verified 日期')
  })

  it.each([
    ['active', 14, 0], ['active', 15, 1], ['active', -1, 1], ['historical', 15, 0]
  ] as const)('checks %s freshness at UTC offset %i days', (status, days, code) => {
    const verified = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10)
    const result = runSpecGate({ 'ACTIVE_SPEC.md': spec(status, verified) })
    expect(result.status).toBe(code)
    if (days > 14) expect(result.output).toContain('距上次验证超过 14 天')
    if (days < 0) expect(result.output).toContain('缺少合法的 last-verified')
    if (status === 'historical') expect(result.output).toContain('historical 仅警告')
  })

  it('active 规范使用当天验证日期可通过', () => {
    const today = new Date().toISOString().slice(0, 10)
    const result = runSpecGate({ 'ACTIVE_SPEC.md': spec('active', today) })
    expect(result.status).toBe(0)
    expect(result.output).toContain('规范检查通过')
  })

  it('draft 规范 last-verified: unverified 仅警告', () => {
    const result = runSpecGate({ 'DRAFT_SPEC.md': spec('draft', 'unverified') })
    expect(result.status).toBe(0)
    expect(result.output).toContain('尚未登记验证日期')
    expect(result.output).toContain('仅警告')
  })
})

describe('G01-G05/G08 真实 Git 规范维护反例', () => {
  const today = new Date().toISOString().slice(0, 10)
  const nested = 'docs/deep/中文 路径.md'
  const original = '# 活跃规范\n> status: active\n> last-verified: ' + today + '\n\n## 重复标题\n## 重复标题\n[自链接](#重复标题-1)\n'
  it('G01 recursive non-SPEC active enters the exact readonly list; lost metadata fails', () => {
    const base = runSpecGate({ [nested]: original }, undefined, ['--list'])
    expect(base.status).toBe(0)
    expect(base.output).toContain(nested)
    expect(base.output).toContain('legacy-gap-not-current-verification')
    for (const field of ['status', 'last-verified']) {
      const bad = runSpecGate({ [nested]: original }, (root) => {
        writeFixture(root, nested, original.replace(new RegExp('^> ' + field + ': .+\\n','m'), ''))
      })
      expect(bad.status).toBe(1)
      expect(bad.output).toContain(nested)
      expect(bad.output).toMatch(/失去 status|last-verified/)
    }
  })
  it('G01 committed active cannot silently downgrade, delete or replace its reviewed inventory', () => {
    for (const mutate of [
      (root: string) => writeFixture(root, nested, original.replace('status: active','status: historical')),
      (root: string) => rmSync(join(root,nested)),
      (root: string) => {
        const path = join(root,'docs/spec-inventory.json')
        const index = JSON.parse(readFileSync(path,'utf8'))
        delete index.legacy[nested]
        writeFileSync(path, JSON.stringify(index))
      }
    ]) {
      const denied = runSpecGate({ [nested]: original }, mutate)
      expect(denied.status).toBe(1)
      expect(denied.output).toMatch(/失去 status|原始 active 集合/)
    }
  })
  it('G04 real links, duplicate Chinese headings and spaces; fake fenced/inline links ignored', () => {
    const prose = original + '[中文路径](<中文 路径.md#重复标题-1>)\n' +
      '~~~markdown\n[假链接](missing.md)\n~~~\n' +
      String.fromCharCode(96) + '[假链接](missing.md)' + String.fromCharCode(96) + '\n'
    expect(runSpecGate({ [nested]: prose }).status).toBe(0)
    for (const value of ['[失效标题](#不存在)\n','[失效文件](missing.md)\n']) {
      const denied = runSpecGate({ [nested]: prose + value })
      expect(denied.status).toBe(1)
      expect(denied.output).toMatch(/失效本地/)
    }
  })
  it('G05 newly introduced active or fake baseline/receipt cannot pass, including committed status', () => {
    const unfounded = '# New\n> status: active\n> last-verified: ' + today + '\n> baseline-commit: fffffffffff\n> verification-evidence: ../entry.md\n'
    for (const commit of [false,true]) {
      const denied = runSpecGate({},(root) => {
        writeFixture(root,nested,unfounded)
        if (commit) {
          fixtureGit(root,'add','.')
          fixtureGit(root,'-c','user.name=Fixture','-c','user.email=fixture@invalid','commit','-qm','unreviewed active')
        }
      })
      expect(denied.status).toBe(1)
      expect(denied.output).toContain('baseline-commit 无法解析')
      expect(denied.output).toContain('缺结构化证据')
    }
  })
  it('G05 an object present only in a developer clone cannot be a current baseline', () => {
    const denied = runSpecGate({}, (root) => {
      const tree = fixtureGit(root, 'rev-parse', 'HEAD^{tree}')
      const orphan = fixtureGit(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid',
        'commit-tree', tree, '-m', 'unpublished local baseline')
      expect(fixtureGit(root, 'cat-file', '-t', orphan)).toBe('commit')
      writeFixture(root, nested, original.replace('> status: active', '> status: active\n> baseline-commit: ' + orphan))
    }, ['--list'])
    expect(denied.status).toBe(1)
    expect(denied.output).toContain('baseline-commit 不在当前候选历史')
    expect(denied.output).toContain('"baselineStatus": "outside-history"')
  })
  it('G02 missing status on pre-existing SPEC fails, G03 impossible UTC date fails', () => {
    const missing = runSpecGate({ 'OLD_SPEC.md': '# Missing status\n> last-verified: ' + today })
    expect(missing.status).toBe(1)
    expect(missing.output).toContain('缺少合法的 status')
    const impossible = runSpecGate({ 'OLD_SPEC.md': original.replace(today,'2026-02-30') })
    expect(impossible.status).toBe(1)
    expect(impossible.output).toContain('缺少合法的 last-verified')
  })
  it('G05 a well-shaped but nonexistent receipt, forged candidate and unverified test cannot promote a rule', () => {
    const denied = runSpecGate({ [nested]: original }, (root) => {
      writeFixture(root,nested,original+'\nNew normative behavior\n')
      const indexPath = join(root,'docs/spec-inventory.json')
      const index = JSON.parse(readFileSync(indexPath,'utf8'))
      index.revisions[nested] = {
        implementation: 'partial', verificationLayers: ['unit'], gaps: ['desktop unverified'],
        tests: [{path: 'test/probe.test.ts',name: 'not a real passing assertion'}],
        receipt: 'docs/spec-evidence/fake.json'
      }
      writeFileSync(indexPath, JSON.stringify(index))
      const rawSha = 'a'.repeat(64)
      writeFixture(root,'docs/spec-evidence/fake-report.json',JSON.stringify({
        kind: 'canvasspec-named-assertion-projection@1', rawReportSha256: rawSha, success:true,testResults:[]
      }))
      writeFixture(root,'docs/spec-evidence/fake.json',JSON.stringify({
        candidate: 'f'.repeat(40), projection: 'docs/spec-evidence/fake-report.json',
        rawReportSha256: rawSha, localReceiptSha256: 'b'.repeat(64), projectionSha256:
          createHash('sha256').update(readFileSync(join(root,'docs/spec-evidence/fake-report.json'))).digest('hex')
      }))
    })
    expect(denied.status).toBe(1)
    expect(denied.output).toContain('缺同一干净候选')
  })
  it('G08 duplicate clause, missing test and empty evidence on closed clause independently fail', () => {
    for (const bad of ['duplicate','test','evidence']) {
      const denied = runSpecGate({},(root) => {
        const path = join(root,'docs/protocol-trace.json')
        const trace = JSON.parse(readFileSync(path,'utf8'))
        if (bad === 'duplicate') trace.rules.push(trace.rules[0])
        else if (bad === 'test') trace.rules[0].tests = ['test/nonexistent.test.ts']
        else { trace.rules[0].status = 'closed'; trace.rules[0].gaps = [] }
        writeFileSync(path, JSON.stringify(trace))
      })
      expect(denied.status).toBe(1)
      expect(denied.output).toContain('EP-01')
      expect(denied.output).toContain(bad === 'duplicate' ? 'ID 无效或重复' : bad === 'test' ? '测试路径失效' : '缺可核验')
    }
  })
})

describe('业务动作分母审计 fixture', () => {
  it('IPC 解析兼容 CRLF、制表符、空白与双引号', () => {
    const source = 'export const IPC = {\r\n\tProject\t: {\r\n\t\tlist : "project:list",\r\n\t},\r\n}'
    expect(parseIpcChannels(source)).toEqual([
      { family: 'Project', key: 'list', channel: 'project:list' }
    ])
  })

  it('Registry 操作重复声明必须失败', () => {
    expect(() =>
      parseRegistryOperationIds([`export const FOO_OPERATIONS = { 'a.b': {}, "a.b": {} }`])
    ).toThrow('Registry operation declared twice: a.b')
  })

  it('IPC 通道缺少 coverage 必须报告 MISSING_COVERAGE', () => {
    const { errors } = auditActions({
      channels: [{ family: 'project', key: 'list', channel: 'project:list' }],
      operations: [],
      coverage: { actions: {} }
    })
    expect(errors).toContain('MISSING_COVERAGE:ipc.project.list (project:list)')
  })

  it('external 映射到不存在的操作必须报告 UNKNOWN_EXTERNAL_OP', () => {
    const { errors } = auditActions({
      channels: [],
      operations: [],
      coverage: {
        actions: {
          'canvas.node.create': { phase: 'external', external: ['missing.op'], gui: 'button' }
        }
      }
    })
    expect(errors).toContain('UNKNOWN_EXTERNAL_OP:canvas.node.create:missing.op')
  })

  it('已不在 IPC 或画布动作分母中的登记必须报告 STALE_ACTION', () => {
    const { errors } = auditActions({
      channels: [],
      operations: [],
      coverage: { actions: { 'ipc.ghost.action': { phase: 'F1' } } }
    })
    expect(errors).toContain('STALE_ACTION:ipc.ghost.action')
  })
})

describe('验收入口必需脚本预检', () => {
  it('声明的必需脚本缺失时直接失败，不静默跳过', () => {
    const directory = mkdtempSync(join(tmpdir(), 'canvas-acceptance-preflight-'))
    try {
      writeFixture(directory, 'out/main/local-agent.js', '')
      const result = runNode(resolve('scripts/verify-acceptance.cjs'), directory, ['--fast'])
      expect(result.status).toBe(2)
      expect(result.output).toContain('MISSING_REQUIRED_SCRIPT')
      expect(result.output).toContain('scripts/mcp-acceptance.cjs')
      expect(result.output).toContain('scripts/mcp-acceptance-optimizations.cjs')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

it('G05 rejects a readable historical object across a real shallow boundary without calling it foreign', () => {
  const fallback = mkdtempSync(join(tmpdir(), 'canvas-spec-depth-one-'))
  try {
    runSpecGate({}, (repo) => {
      const baseline = fixtureGit(repo, 'rev-parse', 'HEAD^')
      writeFixture(repo, 'docs/ANCESTRY_SPEC.md', [
        '# Synthetic ancestry probe', '> status: active',
        '> last-verified: ' + new Date().toISOString().slice(0, 10),
        '> baseline-commit: ' + baseline
      ].join('\n'))
      fixtureGit(repo, 'add', '.')
      fixtureGit(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid', 'commit', '-qm', 'probe')
      const shallowRepo = join(fallback, 'shallow')
      fixtureGit(fallback, 'clone', '--depth=1', '--no-local', pathToFileURL(repo).href, shallowRepo)
      // A promisor remote or cached object can make the historical object readable
      // without supplying the missing ancestry between it and the checked-out tip.
      fixtureGit(shallowRepo, 'fetch', '--depth=1', '--no-tags', 'origin', baseline)
      expect(fixtureGit(shallowRepo, 'rev-parse', '--is-shallow-repository')).toBe('true')
      expect(fixtureGit(shallowRepo, 'rev-list', '--count', 'HEAD')).toBe('1')
      expect(fixtureGit(shallowRepo, 'rev-parse', '--verify', baseline + '^{commit}')).toBe(baseline)
      expect(spawnSync('git', ['merge-base', '--is-ancestor', baseline, 'HEAD'], { cwd: shallowRepo }).status).toBe(1)
      expect(spawnSync('git', ['merge-base', '--is-ancestor', baseline, 'HEAD'], { cwd: repo }).status).toBe(0)
      const result = spawnSync(process.execPath, ['scripts/check-specs.mjs', '--list'], { cwd: shallowRepo, encoding: 'utf8', windowsHide: true })
      expect(result.status).toBe(1)
      const list = JSON.parse(result.stdout) as {
        shallow: boolean
        rows: Array<{ path: string; baselineStatus: string }>
        errors: Array<{ path: string; message: string }>
      }
      expect(list.shallow).toBe(true)
      expect(list.rows.find((r) => r.path === 'docs/ANCESTRY_SPEC.md')?.baselineStatus).toBe('shallow-unresolved')
      for (const path of ['docs/spec-inventory.json', 'docs/ANCESTRY_SPEC.md']) {
        expect(list.errors.some((e) => e.path === path && /浅克隆.*完整历史/.test(e.message))).toBe(true)
      }
    })
  } finally {
    rmSync(fallback, { recursive: true, force: true })
  }
})
