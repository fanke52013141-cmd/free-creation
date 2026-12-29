/* eslint-disable @typescript-eslint/explicit-function-return-type -- repository documentation check */
import { sameEvidenceSource } from './spec-source-fingerprint.mjs'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
// This is the reviewed V2 starting tree, not the checkout's HEAD or a movable branch.
const INITIAL_BASELINE = 'b639c03e91f28d7ee3113e14dffed3291a3b8987'
const INVENTORY = 'docs/spec-inventory.json'
const TRACE = 'docs/protocol-trace.json'
const EXTRA = [
  'docs/NODE_COMPLIANCE_MATRIX.md',
  'docs/local-agent-access/65-AGENT-PARITY-IRON-RULE.md',
  'docs/local-agent-access/02-capability-matrix.md',
  'docs/local-agent-access/03-change-enforcement.md',
  'docs/local-agent-access/15-gui-cli-mcp-parity-plan.md',
  'docs/local-agent-access/16-node-action-coverage.md',
  'docs/canvas-agent-flow/05-node-coordination-standard.md'
]
const UI = new Set([
  'AGENTS.md', 'docs/NODE_UI_STANDARD.md', 'docs/NODE_CANVAS_PRESENTATION_SPEC.md',
  'docs/NODE_REFERENCE_SPEC.md', 'docs/NODE_COLOR_SPEC.md',
  'docs/NODE_OVERVIEW_PANEL_STANDARD.md', 'docs/STORYBOARD_TABLE_STANDARD.md',
  'docs/UI_MODAL_STANDARD.md'
])
const SPEC = /^(?:[A-Z_]+_SPEC|[A-Z_]+_STANDARD)\.md$/
const DAY = 86400000
const today = new Date().toISOString().slice(0, 10)
const rows = []
const errors = []
const warnings = []
const fail = (path, message) => { errors.push({ path, message }); process.stderr.write(`${path} ${message}\n`) }
const warn = (path, message) => { warnings.push({ path, message }); process.stderr.write(`${path} ${message}\n`) }
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 })
const tryGit = (...args) => { try { return git(...args) } catch { return undefined } }
const inScope = (path) => /^(?:[^/]+\.md|docs\/.+\.md)$/i.test(path)
const statusPattern = /^(?:> )?status: (active|historical|draft|review|frozen|living)(?:\s+#.*)?$/
const header = (body) => body.split(/\r?\n/).slice(0, 12)
const meta = (body, field) => header(body).find((line) => line.startsWith(field + ': ') || line.startsWith('> ' + field + ': '))?.replace(/^> /, '').slice(field.length + 2).trim()
const status = (body) => header(body).map((line) => statusPattern.exec(line)?.[1]).find(Boolean)
const cleanPath = (path) => typeof path === 'string' && path.length > 0 && !isAbsolute(path) && !path.includes('\\') && path.split('/').every((part) => part && part !== '.' && part !== '..')
function repoFile(path) {
  if (!cleanPath(path)) return false
  try {
    const full = resolve(root, path)
    return !lstatSync(full).isSymbolicLink() && statSync(full).isFile() && realpathSync(full).startsWith(realpathSync(root) + sep)
  } catch { return false }
}
// root is returned with a trailing slash; resolve() removes it before canonical checks.
const file = (path) => readFileSync(resolve(root, path), 'utf8').replace(/\r\n/g, '\n')
const treeCache = new Map()
const treeFile = (rev, path) => {
  const key = rev + ':' + path
  if (!treeCache.has(key)) treeCache.set(key, tryGit('show', key))
  return treeCache.get(key)
}
const readJson = (path) => JSON.parse(file(path))
const treeJson = (rev, path) => { try { return JSON.parse(treeFile(rev, path)) } catch { return undefined } }
const activeCache = new Map()
const activeIn = (rev) => {
  if (!activeCache.has(rev)) {
    const matches = tryGit('grep', '-l', '-z', '-E', '^(> )?status: active( +#.*)?$', rev, '--', '*.md') ?? ''
    activeCache.set(rev, matches.split('\0').map((s) => s.slice(rev.length + 1)).filter((path) => inScope(path) && status(treeFile(rev, path) ?? '') === 'active'))
  }
  return activeCache.get(rev)
}
function validDate(value) {
  const t = Date.parse(value ?? '')
  return /^\d{4}-\d{2}-\d{2}$/.test(value ?? '') && Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === value && value <= today
}
function prose(body) {
  let fence = null
  return body.split(/\r?\n/).map((line) => {
    const match = /^\s*(`{3,}|~{3,})/.exec(line)
    if (match && !fence) { fence = match[1]; return '' }
    if (fence) {
      if (match && match[1][0] === fence[0] && match[1].length >= fence.length) fence = null
      return ''
    }
    return line.replace(/(`+)(.*?)\1/g, '')
  })
}
function slug(title) {
  return title.toLowerCase().trim().replace(/<[^>]+>/g, '').replace(/[^\p{L}\p{N}\p{M}\p{Extended_Pictographic}_\-\s]/gu, '').replace(/\s/g, '-')
}
function anchors(body) {
  // Keep inline code's text for headings (GitHub headings do include it).
  const result = new Set()
  const counts = new Map()
  let fence = null
  const lines = body.split(/\r?\n/)
  for (const [i, line] of lines.entries()) {
    const match = /^\s*(`{3,}|~{3,})/.exec(line)
    if (match && !fence) { fence = match[1]; continue }
    if (fence) {
      if (match && match[1][0] === fence[0] && match[1].length >= fence.length) fence = null
      continue
    }
    for (const anchor of line.matchAll(/<(?:a|span)\s+(?:id|name)=["']([^"']+)["']/gi)) result.add(anchor[1])
    const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)?.[1] ??
      (line.trim() && /^\s{0,3}(?:=+|-+)\s*$/.test(lines[i + 1] ?? '') ? line.trim() : null)
    if (!heading) continue
    const base = slug(heading.replace(/\[([^\]]*)\]\([^)]+\)/g, '$1'))
    let n = counts.get(base) ?? 0
    let id = n ? `${base}-${n}` : base
    while (result.has(id)) { n++; id = `${base}-${n}` }
    counts.set(base, n + 1)
    result.add(id)
  }
  return result
}
function localLink(path, raw, report) {
  raw = raw.trim().replace(/^<|>$/g, '')
  if (!raw || /^(?:https?:|mailto:|conversation:|file:)/.test(raw)) return
  let [name, fragment] = raw.split('#', 2)
  try { name = decodeURIComponent(name); fragment = fragment && decodeURIComponent(fragment) } catch { report(`本地链接编码无效：${raw}`); return }
  const full = name ? resolve(root, dirname(path), name) : resolve(root, path)
  if (!existsSync(full) || realpathSync(full) !== realpathSync(root) && !realpathSync(full).startsWith(realpathSync(root) + sep)) {
    report(`存在失效本地链接：${raw}`); return
  }
  if (fragment && /\.md$/i.test(full) && !anchors(readFileSync(full, 'utf8')).has(fragment)) report(`存在失效本地标题锚点：${raw}`)
  if (fragment && !/\.md$/i.test(full) && /^L\d+(?:-L\d+)?$/.test(fragment)) {
    const [first, last = first] = fragment.match(/\d+/g).map(Number)
    if (!statSync(full).isFile() || first < 1 || last < first || last > readFileSync(full, 'utf8').split(/\r?\n/).length) report(`存在失效源码行锚点：${raw}`)
  }
}
function checkProse(path, body, active = false) {
  const lines = prose(body)
  for (const [i, line] of lines.entries()) {
    const report = (text) => fail(path, `第 ${i + 1} 行${text}`)
    for (const match of line.matchAll(/\[[^\]]*\]\((<[^>]+>|[^)]+)\)/g)) localLink(path, match[1], report)
    if (UI.has(path) && !/13[–-]§?21|13-21|NODE_UI_STANDARD-history|历史档案/.test(line) && /§(?:1[3-9]|20|21)(?:\.\d+)?(?![0-9])/.test(line)) report('引用了已归档的 UI 历史章节（§13–§21），请改引现行条款')
    if ((active || path === 'AGENTS.md') && /当前共\s*\d+\s*(?:项|种|个|类)/.test(line)) report('使用了手写当前计数，请引用机器清单')
  }
  if (active) {
    const text = lines.join('\n')
    for (const phrase of ['当前权威', '唯一现行权威', '唯一现行裁决']) if (text.split(phrase).length > 2) fail(path, `同一文档内「${phrase}」最多出现 1 次`)
    if (text.includes('设计提案，未实施')) fail(path, 'active 规范不得混排「设计提案，未实施」段落（请移入 design/ 或归档）')
  }
}
function resolveCommit(ref) {
  if (!/^[0-9a-f]{7,40}$/.test(ref ?? '')) return null
  return tryGit('rev-parse', '--verify', `${ref}^{commit}`)?.trim() ?? null
}
// Resolving an object is insufficient: a local-only commit may not travel with this candidate.
const ancestors = new Map()
function inCandidateHistory(commit) {
  if (!ancestors.has(commit)) ancestors.set(commit, tryGit('merge-base', '--is-ancestor', commit, 'HEAD') !== undefined)
  return ancestors.get(commit)
}
const shallow = tryGit('rev-parse', '--is-shallow-repository')?.trim() === 'true'
const baselineAvailable = resolveCommit(INITIAL_BASELINE) === INITIAL_BASELINE
// A shallow/promisor clone can read a cached commit and still lack the path to HEAD.
if (!baselineAvailable || !inCandidateHistory(INITIAL_BASELINE)) fail(INVENTORY, shallow ? '浅克隆：无法核验原 active 集合；须补完整历史' : '原始评审基线 SHA 不可达')
const baseline = new Map((baselineAvailable ? activeIn(INITIAL_BASELINE) : []).map((path) => [path, treeFile(INITIAL_BASELINE, path)]))
const targets = new Set([...EXTRA, ...baseline.keys()])
const present = (tryGit('ls-files', '-z', '--cached', '--others', '--exclude-standard') ?? '').split('\0').filter(inScope)
for (const path of present) if ((repoFile(path) && status(file(path)) === 'active') || (!path.slice(5).includes('/') && SPEC.test(path.split('/').at(-1)))) targets.add(path)
let inventory
try { inventory = readJson(INVENTORY) } catch { fail(INVENTORY, '缺少或损坏的现行文档范围索引'); inventory = {} }
if (inventory.sourceCommit !== INITIAL_BASELINE) fail(INVENTORY, 'legacy sourceCommit 不等于原评审基线')
const legacy = inventory.legacy ?? {}
if (Object.keys(legacy).sort().join('\n') !== [...baseline.keys()].sort().join('\n')) fail(INVENTORY, '原始 active 集合与 Git 基线不符')
for (const [path, body] of baseline) {
  const row = legacy[path]
  if (!row || row.baselineCommit !== (meta(body, 'baseline-commit') ?? null) || row.verificationEvidence !== (meta(body, 'verification-evidence') ?? null) || row.lastVerified !== meta(body, 'last-verified') || row.bodySha256 !== hash(body) || !['unimplemented','partial','implemented'].includes(row.implementation) || !Array.isArray(row.verificationLayers) || row.verificationLayers.length || !Array.isArray(row.gaps) || !row.gaps.length) fail(path, '历史依据不等于原评审清单')
}
const revisions = inventory.revisions ?? {}
const migrations = inventory.migrations ?? {}
for (const rev of ['HEAD', 'HEAD^', 'refs/remotes/origin/main']) {
  if (!tryGit('rev-parse', '--verify', rev)) continue
  for (const path of activeIn(rev)) targets.add(path)
  const old = treeJson(rev, INVENTORY)
  for (const path of Object.keys(old?.revisions ?? {})) targets.add(path)
  for (const path of Object.keys(old?.migrations ?? {})) targets.add(path)
}
for (const path of Object.keys(revisions)) targets.add(path)
for (const path of Object.keys(migrations)) targets.add(path)

const sourceMatches = new Map()
function verifyNamedEvidence(path, row) {
  const bad = (message) => { fail(path, message); return false }
  if (!row || !['unimplemented', 'partial', 'implemented'].includes(row.implementation) ||
      !Array.isArray(row.gaps) || !row.gaps.every((s) => typeof s === 'string' && s.trim()) ||
      !Array.isArray(row.tests) || !row.tests.length || !row.tests.every((t) => t && typeof t.path === 'string' && typeof t.name === 'string' && t.name.trim()) ||
      !Array.isArray(row.verificationLayers) || row.verificationLayers.length !== 1 || row.verificationLayers[0] !== 'unit') return bad('新增/变更现行约束缺结构化证据、测试或实际验证层；桌面/外部不得由单元报告代证')
  if (!repoFile(row.receipt) || !row.receipt.startsWith('docs/spec-evidence/')) return bad('证据收据路径缺失、不安全或不可读')
  let receipt, report
  try {
    receipt = readJson(row.receipt)
    if (!repoFile(receipt.projection) || !receipt.projection.startsWith('docs/spec-evidence/') || receipt.projection === row.receipt ||
        hash(readFileSync(resolve(root, receipt.projection))) !== receipt.projectionSha256 ||
        !/^[0-9a-f]{64}$/.test(receipt.rawReportSha256 ?? '') || !/^[0-9a-f]{64}$/.test(receipt.localReceiptSha256 ?? '')) return bad('脱敏命名断言投影或私有原始报告摘要缺失、不一致')
    report = readJson(receipt.projection)
    if (report.kind !== 'canvasspec-named-assertion-projection@1' || report.rawReportSha256 !== receipt.rawReportSha256) return bad('投影未绑定原始报告')
  } catch { return bad('证据收据或报告解析失败') }
  const commit = resolveCommit(receipt.candidate)
  if (!commit || commit !== receipt.candidate || receipt.startHead !== commit || receipt.endHead !== commit ||
      !/^[a-f0-9]{40}$/.test(receipt.sourceTree ?? '') || tryGit('rev-parse', `${commit}^{tree}`)?.trim() !== receipt.sourceTree ||
      receipt.exitCode !== 0 || receipt.startClean !== true || receipt.endClean !== true ||
      !Number.isFinite(Date.parse(receipt.startedAt)) || Date.parse(receipt.endedAt) < Date.parse(receipt.startedAt) || !Number.isFinite(Date.parse(receipt.endedAt))) return bad('缺同一干净候选、有效时间、零退出码的原始命令回执')
  if (!inCandidateHistory(commit)) return bad(shallow ? '浅克隆：无法确认收据候选的祖先关系；须补完整历史' : '证据候选不在当前历史')
  if (!Array.isArray(receipt.command) || receipt.command.slice(0, 3).join(' ') !== 'node scripts/run-vitest.cjs run' || !Array.isArray(receipt.testFiles) ||
      !row.tests.every((t) => /^test\/.+\.test\.[cm]?[jt]sx?$/.test(t.path) && repoFile(t.path) && receipt.testFiles.includes(t.path) && receipt.command.includes(t.path) && treeFile(commit, t.path) === file(t.path))) return bad('测试路径、执行命令或测试源码与被证候选不符')
  if (report.success !== true || report.numFailedTests !== 0 || report.numPendingTests !== 0 || report.numTodoTests !== 0 ||
      !Number.isInteger(report.numTotalTests) || report.numTotalTests <= 0 || report.numPassedTests !== report.numTotalTests ||
      !Number.isFinite(report.startTime) || report.startTime < Date.parse(receipt.startedAt) || report.startTime > Date.parse(receipt.endedAt) ||
      !Array.isArray(report.testResults)) return bad('原始测试报告未全通过、含跳过或未与命令时间绑定')
  const actualFiles = report.testResults.map((r) => receipt.testFiles.find((p) => r.name === p))
  if (new Set(actualFiles).size !== actualFiles.length || report.testResults.some((r) =>
      r.status !== 'passed' || !Number.isInteger(r.assertionCount) || r.assertionCount <= 0 || r.passedCount !== r.assertionCount ||
      !Array.isArray(r.assertionResults) || !r.assertionResults.length ||
      new Set(r.assertionResults.map((a) => a.fullName)).size !== r.assertionResults.length ||
      r.assertionResults.some((a) => typeof a.fullName !== 'string' || !a.fullName.trim() || a.status !== 'passed' || !Number.isFinite(a.duration)) ) ||
      report.testResults.reduce((total,r) => total+r.assertionCount,0) !== report.numTotalTests) return bad('脱敏投影出现重复、跳过或断言总量不符')
  if (actualFiles.some((p) => !p) || [...new Set(actualFiles)].sort().join('\n') !== [...new Set(receipt.testFiles)].sort().join('\n') ||
      receipt.command.slice(3,6).join(' ') !== '--maxWorkers=1 --minWorkers=1 --reporter=json' ||
      receipt.command[6] !== '--outputFile=<isolated-report>' ||
      receipt.command.slice(7).sort().join('\n') !== [...receipt.testFiles].sort().join('\n')) return bad('执行命令、收据与报告文件集合不一致')
  if (!sourceMatches.has(commit)) sourceMatches.set(commit, sameEvidenceSource(tryGit, commit))
  if (!sourceMatches.get(commit)) return bad('证据之后的运行源码或测试发生变化，须重新取证（仅允许 G1 收据、投影和索引差异）')

  if (treeFile(commit, path) !== file(path)) return bad('规范内容与被证候选不符')
  for (const test of row.tests) {
    const suite = report.testResults.find((r) => r.name === test.path)
    if (suite?.status !== 'passed' || !suite.assertionResults?.some((a) => a.fullName === test.name && a.status === 'passed' && Number.isFinite(a.duration))) return bad(`未找到真实通过的命名断言：${test.path} / ${test.name}`)
  }
  return true
}
const evidenceResult = new Map()
for (const path of [...targets].sort()) {
  const exists = repoFile(path)
  const body = exists ? file(path) : ''
  const state = status(body)
  const priorActive = baseline.has(path) || Object.hasOwn(revisions, path) || ['HEAD','HEAD^','refs/remotes/origin/main'].some((rev) => status(treeFile(rev, path) ?? '') === 'active')
  const migration = migrations[path]
  if (priorActive && state !== 'active') {
    if (!migration || typeof migration.reason !== 'string' || !migration.reason.trim() || !inScope(migration.target) || migration.target === path || !repoFile(migration.target) || status(file(migration.target)) !== 'active' || !migration.evidence || !repoFile(migration.evidence) || revisions[migration.target]?.receipt !== migration.evidence) fail(path, '已收录 active 文档失去 status、降级、移出或删除；必须提交有效迁移去向、理由、证据')
  }
  if (!exists) { if (!priorActive || !migration) fail(path, '规范文件缺失'); continue }
  const verified = meta(body, 'last-verified')
  const ref = meta(body, 'baseline-commit')
  const refCommit = resolveCommit(ref)
  const reachable = refCommit && inCandidateHistory(refCommit)
  const original = baseline.get(path)
  const unchanged = original === body
  const row = { path, status: state ?? null, lastVerified: verified ?? null, baselineCommit: ref ?? null, baselineStatus: refCommit ? (reachable ? 'reachable' : (shallow ? 'shallow-unresolved' : 'outside-history')) : (ref ? (shallow ? 'shallow-unresolved' : 'unreachable') : 'missing'), evidence: meta(body,'verification-evidence') ?? null, coverage: 'not-verified-here', legacy: Boolean(original) }
  rows.push(row)
  if (!state) fail(path, '缺少合法的 status')
  if (state === 'active') {
    if (verified === 'unverified') fail(path, 'active 规范必须登记 last-verified 日期')
    else if (!validDate(verified)) fail(path, '缺少合法的 last-verified')
    else if (Date.parse(today) - Date.parse(verified) > 14 * DAY) fail(path, `距上次验证超过 14 天（${verified}）`)
    const sameLegacyRef = Boolean(original) && ref === meta(original,'baseline-commit')
    if (!refCommit) (sameLegacyRef ? warn : fail)(path, ref ? `${shallow ? '浅克隆：' : ''}baseline-commit 无法解析 ${ref}${sameLegacyRef ? '（原历史缺口，待补验）' : ''}` : 'baseline-commit 缺失（历史缺口须登记）')
    else if (!reachable) (sameLegacyRef ? warn : fail)(path, shallow ? `浅克隆：无法确认 baseline-commit 的祖先关系；须补完整历史：${ref}` : `baseline-commit 不在当前候选历史：${ref}`)
    const ev = meta(body,'verification-evidence')
    if (!ev) (original && ev === meta(original,'verification-evidence') ? warn : fail)(path, 'verification-evidence 缺失')
    else if (!ev.includes('](')) localLink(path, ev, (m) => fail(path, `verification-evidence ${m}`))
    if (!unchanged || Object.hasOwn(revisions,path)) {
      const ok = verifyNamedEvidence(path, revisions[path]); evidenceResult.set(path, ok)
      row.coverage = ok ? 'named-unit-only' : 'candidate-evidence-missing'
    } else row.coverage = 'legacy-gap-not-current-verification'
    checkProse(path, body, true)
  } else if (verified === 'unverified') warn(path, `尚未登记验证日期（${state ?? 'unknown'} 仅警告）`)
  else if (!validDate(verified)) warn(path, `last-verified 无效（${state ?? 'unknown'} 仅警告）`)
  else if (Date.parse(today) - Date.parse(verified) > 14 * DAY) warn(path, `距上次验证超过 14 天（${verified}，${state ?? 'unknown'} 仅警告）`)
}
for (const path of ['AGENTS.md', 'docs/ENGINEERING_GUIDE.md', 'docs/BACKLOG.md']) {
  if (!repoFile(path)) fail(path, '入口缺失')
  else checkProse(path,file(path))
}
try {
  const trace = readJson(TRACE)
  const seen = new Set()
  if (!Array.isArray(trace.rules)) throw new Error('rules 非数组')
  for (const r of trace.rules) {
    const path = `${TRACE} ${r.id}`
    if (!/^(?:EP-0[1-8]|(?:NC|NF|AF)-\d+(?:\.\d+[a-z]?)?)$/.test(r.id ?? '') || seen.has(r.id)) fail(path, '条款 ID 无效或重复')
    seen.add(r.id)
    if (!inScope(r.ownerDoc) || !repoFile(r.ownerDoc) || !anchors(file(r.ownerDoc)).has(r.anchor) || (r.id?.startsWith('EP-') && r.anchor !== r.id.toLowerCase() && !r.anchor?.startsWith(r.id.toLowerCase()+'-'))) fail(path, '条款孤立或标题锚点无效')
    if (!Array.isArray(r.tests) || !r.tests.length || !r.tests.every((p) => /^test\/.+\.test\.[cm]?[jt]sx?$/.test(p) && repoFile(p))) fail(path, '测试路径失效或无测试')
    if (!['unimplemented','partial','implemented'].includes(r.implementation) || !['open','closed'].includes(r.status) || typeof r.scope !== 'string' || !r.scope.trim() || !Array.isArray(r.gaps) || !Array.isArray(r.evidence)) fail(path, '条款缺实现状态、范围、证据或缺口')
    if (r.status === 'closed' && (!r.evidence.length || !evidenceResult.get(r.ownerDoc) || !r.evidence.every((e) => e === revisions[r.ownerDoc]?.receipt) || r.gaps.length)) fail(path, '已关闭条款缺可核验命名测试依据或仍有缺口')
    if (r.status === 'open' && !r.gaps?.length) fail(path, '开放条款必须说明缺口')
  }
  for (let i = 1; i <= 8; i++) if (!seen.has('EP-0' + i)) fail(TRACE, `缺公共条款 EP-0${i}`)
  for (const rev of ['HEAD','HEAD^','refs/remotes/origin/main']) for (const previous of treeJson(rev,TRACE)?.rules ?? []) {
    if (!seen.has(previous.id)) fail(TRACE, `已登记条款 ${previous.id} 被移除，须保留原 ID 与迁移追溯`)
  }

} catch (error) { fail(TRACE, `追踪索引无效：${error.message}`) }

if (process.argv.includes('--list')) process.stdout.write(JSON.stringify({ sourceCommit: INITIAL_BASELINE, shallow, rows, errors, warnings }, null, 2) + '\n')
else if (!errors.length) process.stdout.write('规范检查通过\n')
process.exitCode = errors.length ? 1 : 0
