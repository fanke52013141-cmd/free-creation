/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
'use strict'
// Windows hosted QA driver. Evidence is command/file/fixture scoped. The result
// never asserts the 418 business rows or human decisions passed automatically.
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawnSync, execFileSync } = require('node:child_process')
const diag = require('./full-diagnostics.cjs')
const {nativeExtraPass}=require('./e6-extra-native-verifier.cjs')
const { stripVTControlCharacters } = require('node:util')
const MANIFEST_HASH = '4e6dff959015f73de68610c6602c3adc0b427d2a31e7f88726e052c0a4168e43'
const manifestPath = path.join(__dirname, 'windows-ci-manifest.json')
const hash = value => crypto.createHash('sha256').update(value).digest('hex')
const requireThat = (ok, reason) => { if (!ok) throw new Error(reason) }
const readJSON = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
const sorted = xs => [...xs].sort()
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const normalize = v => v.replaceAll('\\', '/')
const uniq = xs => sorted(new Set(xs))
const testPath = /^test\/[A-Za-z0-9_./-]+\.test\.tsx?$/
const untrustedSecret = /(?:\bBearer\s+\S+|\b(?:sk[-_]|gh[pousr]_|github_pat_|AQ\.)[A-Za-z0-9._-]{8,}|(?:https?:\/\/)[^\s/@:]+:[^\s/@]+@)/gi
const privateField = /(?:authorization|cookie|password|passphrase|credential|secret|api.?key|private.?key|access.?token|refresh.?token|connection.?token|^(?:token|headers|prompt|systemPrompt|messages|responseBody|rawResponse|rawRequest)$)/i
const unsafeLine = /(?:Authorization:|API[_ -]?KEY\s*[:=]|ACCESS[_ -]?TOKEN\s*[:=]|password\s*[:=]|BEGIN (?:RSA |EC )?PRIVATE KEY)/i
function sanitizeText(s, roots = []) {
  let value = String(s).replace(untrustedSecret, '[redacted]')
  for (const root of roots.filter(Boolean).sort((a, b) => b.length - a.length)) {
    value = value.split(root).join('[qa-root]').split(normalize(root)).join('[qa-root]')
  }
  // No general log text, environment dumps or auth headers.
  if (unsafeLine.test(value)) return '[redacted sensitive line]'
  return value
}
function sanitizeObject(value, roots) {
  if (Array.isArray(value)) return value.map(x => sanitizeObject(x, roots))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, x]) =>
    [key, privateField.test(key) ? '[redacted]' : sanitizeObject(x, roots)]))
  return typeof value === 'string' ? sanitizeText(value, roots) : value
}
function loadManifest() {
  const source = fs.readFileSync(manifestPath)
  requireThat(hash(source) === MANIFEST_HASH, 'MANIFEST_DIGEST_CHANGED_REVIEW_REQUIRED')
  const m = JSON.parse(source)
  requireThat(m.primary.length === 57 && m.supplement.length === 11 &&
    uniq([...m.primary, ...m.supplement]).length === 68 &&
    [...m.primary, ...m.supplement].every(x => testPath.test(x) && !x.includes('..')), 'MANIFEST_TEST_SCOPE')
  requireThat(/^[a-f0-9]{64}$/.test(m.mappedFileListSha256) && m.mappedEvidenceFileCount > 0 &&
    m.mappedEvidenceFiles.length === m.mappedEvidenceFileCount &&
    uniq(m.mappedEvidenceFiles).length === m.mappedEvidenceFileCount &&
    m.mappedEvidenceFiles.every(x=>testPath.test(x) && !x.includes('..')), 'MAPPED_TEST_SCOPE')
  requireThat(Array.isArray(m.repairCoverage) && m.repairCoverage.length === 8 &&
    uniq(m.repairCoverage).length === 8 && m.repairCoverage.every(x => testPath.test(x) && !x.includes('..')), 'REPAIR_TEST_SCOPE')
  requireThat(m.caseKeys.length === 418 && m.caseKeys.every(x => Array.isArray(x) && x.length === 3 && x.every(k => typeof k === 'string' && k.trim())) &&
    new Set(m.caseKeys.map(k => JSON.stringify(k))).size === 418 &&
    new Set(m.caseKeys.map(k => k[0])).size === 82, 'MANIFEST_CASE_SCOPE')
  return m
}
function assessTests(report, wanted, root) {
  const result = report.testResults
  requireThat(Array.isArray(result) && result.every(s => typeof s.name === 'string' && Array.isArray(s.assertionResults)), 'BAD_TEST_REPORT')
  const actual = result.map(s => normalize(path.relative(root, path.resolve(root, s.name))))
  const tests = result.map((s, i) => ({
    file: actual[i], status: s.status,
    assertions: s.assertionResults.map(a => ({ fullName: a.fullName, status: a.status, duration: a.duration }))
  }))
  const assertions = tests.flatMap(t => t.assertions)
  const statuses = assertions.reduce((acc, a) => { acc[a.status] = (acc[a.status] ?? 0) + 1; return acc }, {})
  const valid = wanted.length > 0 &&
    same(sorted(actual), sorted(wanted)) && new Set(actual).size === actual.length &&
    report.success === true && report.numTotalTests === assertions.length &&
    report.numPassedTests === assertions.length && assertions.length > 0 &&
    ['numPendingTests', 'numTodoTests', 'numFailedTests'].every(k => report[k] === 0) &&
    tests.every(t => t.status === 'passed' && t.assertions.length) &&
    assertions.every(a => a.status === 'passed' && typeof a.fullName === 'string' && a.fullName.trim())
  return { valid, statuses, expectedFiles: sorted(wanted), actualFiles: sorted(actual), tests }
}
// Standalone standard Node 24 (not Electron ABI). Every TAP line is freshly
// executed by the local HTTP fixtures; publish only counts, status and digests.
function assessNode24Tap(stdout) {
  stdout=stdout.replace(/\r\n/g,'\n')
  const metrics = {}
  const summaryKeys = ['tests','suites','pass','fail','cancelled','skipped','todo']
  for (const key of summaryKeys) {
    const hits = [...stdout.matchAll(new RegExp('^# '+key+' (\\d+)\\s*$', 'gm'))]
    metrics[key] = hits.length === 1 ? Number(hits[0][1]) : null
  }
  const plans = [...stdout.matchAll(/^1\.\.(\d+)\s*$/gm)]
  const executed = [...stdout.matchAll(/^ok (\d+) - [^\r\n]+$/gm)].map(m=>Number(m[1]))
  const valid = plans.length === 1 && Number(plans[0][1]) === 27 &&
    same(executed, Array.from({length:27},(_,i)=>i+1)) &&
    metrics.tests === 27 && metrics.pass === 27 &&
    ['suites','fail','cancelled','skipped','todo'].every(k=>metrics[k]===0) &&
    !/^not ok /m.test(stdout) && !/^ok .*# (?:SKIP|TODO)\b/im.test(stdout)
  return { valid, metrics, executed: executed.length }
}
function assessFull(status, summary, wanted) {
  return status?.status === 'passed' && status.exitCode === 0 && !!status.finishedAt &&
    summary?.qaEdition === 'personal' && summary.productionEdition === 'default' &&
    summary.planned === wanted.length && Array.isArray(summary.results) &&
    same(wanted, summary.results.map(x => x.script)) &&
    summary.results.every(x => x.status === 'passed' && x.code === 0)
}
function nativePass(label, report) {
  if (label === 'desktop-adoption') return report.ok === true && !!report.runs?.cli && !!report.runs?.mcp &&
    report.humanDecisionEvidence === 'synthetic-fixture-only' && !!report.checks?.length
  if (label === 'desktop-composite' || label === 'desktop-legacy') {
    const scenarios = label === 'desktop-composite' ? ['H01', 'H09', 'H10-direct', 'H10-indirect'] : ['runtimeVersion=1']
    const expected = ['cli', 'mcp'].flatMap(t => scenarios.map(s => t + ':' + s))
    return report.status === 'passed' && Array.isArray(report.scenarios) &&
      same(sorted(expected), sorted(report.scenarios.map(s => s.transport + ':' + s.scenario))) &&
      (label === 'desktop-legacy' || (report.restartVerified === true &&
        Array.isArray(report.humanConfirmations) && report.humanConfirmations.length > 0 &&
        report.humanConfirmations.every(h => h.mode === 'windows-uia-invoke')))
  }
  if (report.status !== 'pass' || report.model !== 'fixture') return false
  if (label === 'desktop-graph') {
    const graph=report.report
    const rework=graph?.localRework
    return graph?.status==='pass' && typeof graph.projectId==='string' && !!graph.projectId &&
      typeof graph.rootTaskId==='string' && !!graph.rootTaskId &&
      graph.collaborationRounds===2 && graph.reviewRevision===1 &&
      graph.finalOutput==='交付：private-e2-material' && rework?.keptDeliveries===2 &&
      same(rework.impacted,['shape:e2-review','shape:e2-down']) &&
      typeof rework.oldDownstreamTask==='string' && !!rework.oldDownstreamTask &&
      typeof rework.newDownstreamTask==='string' && !!rework.newDownstreamTask &&
      rework.newDownstreamTask!==rework.oldDownstreamTask
  }
  if (label !== 'desktop-v2-routing') return false
  const expected = ['dead-three-hop','xor-left','xor-right','parallel-forward','parallel-reverse'].flatMap(s=>['GUI','CLI','MCP'].map(e=>s+':'+e))
  const matrix = report.report?.matrix
  return Array.isArray(matrix) && same(sorted(expected),sorted(matrix.map(x=>x.scenario+':'+x.surface))) &&
    matrix.every(x=>x.excludedCommandCount===0 && !!x.exit?.length && same(x.reconciled,['CLI','MCP'])) &&
    matrix.filter(x=>x.scenario.startsWith('parallel-')).every(x=>
      x.firstCommittedBeforeSecond===true && same(x.toolCommandCounts,[1,1]) && same(x.declaredOrder,['left','right']) &&
      same([x.observedFirst,x.observedSecond],x.scenario==='parallel-forward'?['left','right']:['right','left']) &&
      x.exit.length===2 && x.exit.every(ref=>typeof ref.versionId==='string' && ref.versionId) && x.exit[0].versionId!==x.exit[1].versionId) &&
    report.report.e7WrongPortCount===2
}
function main() {
  const root = fs.realpathSync(process.cwd())
  const [publicRoot, isolationRoot] = process.argv.slice(2).map(p => fs.realpathSync(p))
  const roots = [root, publicRoot, isolationRoot]
  const sha = process.env.GITHUB_SHA
  const node24 = process.env.CANVAS_V2_NODE24_PATH
  requireThat(process.platform === 'win32' && process.env.GITHUB_ACTIONS === 'true' &&
    process.env.RUNNER_ENVIRONMENT === 'github-hosted' && process.env.CANVAS_V2_ISOLATED_RUNNING === '1' &&
    /^refs\/heads\/qa\/foundation-v2-[A-Za-z0-9._-]+$/.test(process.env.GITHUB_REF) &&
    /^[a-f0-9]{40}$/.test(sha), 'HOSTED_WINDOWS_QA_ONLY')
  const isolateReceipt = readJSON(path.join(publicRoot, 'isolation.json'))
  requireThat(isolateReceipt.status === 'active' && /^v24\./.test(isolateReceipt.node24Version) &&
    /^v22\./.test(process.version) &&
    typeof node24 === 'string' && path.isAbsolute(node24) && fs.statSync(node24).isFile() &&
    node24.toLowerCase() !== process.execPath.toLowerCase() &&
    hash(fs.readFileSync(node24)) === isolateReceipt.node24Sha256 &&
    execFileSync(node24,['--version'], {cwd:root,windowsHide:true,timeout:10000}).toString().trim()===isolateReceipt.node24Version,
    'ISOLATION_AND_TWO_RUNTIMES_REQUIRED')
  const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
  const candidate = () => {
    const head = git('rev-parse', 'HEAD').toString().trim()
    const tree = git('rev-parse', 'HEAD^{tree}').toString().trim()
    const clean = git('status', '--porcelain=v1', '-uall').length === 0
    return { head, tree, clean }
  }
  const diagnostic = diag.diagnosticSource(root,sha)
  const initial = candidate()
  requireThat(initial.head === sha && initial.clean, 'CANDIDATE_NOT_CLEAN_EXACT_SHA')
  const stamp = hash(JSON.stringify(initial))
  const checkCandidate = () => requireThat(same(initial, candidate()), 'CANDIDATE_CHANGED')
  const m = loadManifest()
  git('merge-base', '--is-ancestor', m.base, sha)
  const affected = git('diff', '--name-only', '--diff-filter=AMRT', '-z', m.base, sha, '--', 'test').toString().split('\0')
    .filter(p => testPath.test(p))
  const additional = uniq([...m.supplement, ...m.mappedEvidenceFiles, ...m.repairCoverage, ...affected]).filter(p => !m.primary.includes(p))
  const selected = uniq([...m.primary, ...additional])
  for (const name of selected) requireThat(!name.includes('..') && fs.statSync(path.join(root, name)).isFile(), 'MISSING_TEST_FILE')
  const write = (filename, object) => fs.writeFileSync(path.join(publicRoot, filename), JSON.stringify(sanitizeObject(object, roots), null, 2) + '\n', { flag: 'wx' })
  const rawRoot = fs.mkdtempSync(path.join(isolationRoot, 'raw-'))
  const rawQa = path.join(rawRoot, 'qa-output')
  fs.mkdirSync(rawQa)
  const receipts = []
  const planned = ['candidate-specs','candidate-log','candidate-access','candidate-parity','baseline','supplemental','retry-node24',
    'contract','lint','types','qa-build','G09-negative-roots','desktop-adoption','desktop-composite','desktop-legacy','desktop-graph',
    'desktop-v2-routing','desktop-v2-routing-extra','full','work-diff','index-diff']
  const noBypasses = ['CANVAS_AGENT_DESKTOP_BUILD_DIR','CANVAS_LOCAL_AGENT_INSTALL_ROOT','CANVAS_AGENT_PROBE_KEY',
    'CANVAS_NODE_CONTRACTS_WRITE','CANVAS_ACCEPTANCE_KEEP_FIXTURE','CANVAS_LICENSE_DEV_BYPASS','CANVAS_PER03_WAIT_REPORT','CANVAS_DISTRIBUTION']
  const baseEnv = { ...process.env, CANVAS_QA_OUTPUT_ROOT: rawQa }
  for (const name of noBypasses) requireThat(!baseEnv[name], 'UNEXPECTED_QA_ENVIRONMENT')
  requireThat(!baseEnv.CANVAS_ACCEPTANCE_HUMAN_REVIEW, 'CI_FIXTURE_NOT_HUMAN_REVIEW')
  const native = {
    'desktop-adoption': [path.join(root, 'qa/local-agent-access/agent-flow-context-adoption-e2e/report.json')],
    'desktop-composite': [path.join(root, 'qa/local-agent-access/composite-remediation-e2e/report.json')],
    'desktop-legacy': [path.join(root, 'qa/local-agent-access/composite-legacy-runtime-e2e/report.json')],
    'desktop-graph': [path.join(rawQa, 'qa/agent-end-to-end-graph/desktop/execute-report.json')],
    'desktop-v2-routing': [path.join(rawQa, 'qa/v2-e6-routing/desktop/execute-report.json'),
      path.join(rawQa, 'qa/v2-e6-routing/desktop/v2-routing-partial.json')],
    'desktop-v2-routing-extra': ['execute-report.json','reopen-report.json','supplier-reopen-check.json','v2-routing-partial.json']
      .map(name=>path.join(rawQa,'qa/v2-e6-routing-extra/desktop',name))
  }
  for (const files of Object.values(native)) for (const file of files) requireThat(!fs.existsSync(file), 'STALE_NATIVE_RECEIPT')
  write('candidate.json', { stamp, ...initial, toolVersion: process.version, platform: process.platform,
    runId: process.env.GITHUB_RUN_ID, runAttempt: process.env.GITHUB_RUN_ATTEMPT, base: m.base,
    source: m.source, derivedManifestSha256: MANIFEST_HASH, selected, primary: m.primary, additional, planned,
    mappedFileListSha256: m.mappedFileListSha256, mappedEvidenceFiles: m.mappedEvidenceFiles, repairCoverage: m.repairCoverage,
    addedPaidRequestsAuthorized: 0, humanApproval: 'not-performed', fixtureDecisions: 'programmatic synthetic fixtures only', nativeClaim: 'source QA Electron on hosted Windows, not packaged distribution' })
  // This intentionally does not reproduce user manual text or award row verdicts.
  write('case-keys.json', { stamp, source: m.source, rows: m.caseKeys.map(([id, entry, variant]) =>
    ({ id, entry, variant, verdict: 'not-run-or-pending-independent-row-review' })) })
  const publicReceipt = record => {
    receipts.push(record)
    write(record.label + '.receipt.json', record)
    console.log(record.label, record.result, record.exitCode ?? '-', record.reason ?? '')
  }
  function command(label, program, args, options = {}) {
    const record = { label, stamp, start: initial, startedAt: new Date().toISOString(), program, args,
      result: 'blocked', reason: 'interrupted', exitCode: null }
    const log = path.join(rawRoot, label + '.log')
    let fd
    try {
      checkCandidate()
      requireThat(!options.precondition || options.precondition(), 'PRECONDITION_NOT_MET')
      fd = fs.openSync(log, 'wx')
      // Only pnpm uses cmd.exe to launch its locked .cmd shim, with fixed labels.
      if (program === 'pnpm') requireThat(args.length === 2 && args[0] === 'run' && /^[a-z0-9:-]+$/.test(args[1]), 'BAD_PNPM_ARGS')
      const child = spawnSync(program === 'node' ? process.execPath : program === 'node24' ? node24 : program, args, {
        cwd: root, env: { ...baseEnv, ...options.env }, shell: program === 'pnpm',
        stdio: ['ignore', fd, fd], windowsHide: true, timeout: options.timeout ?? 1_200_000
      })
      record.exitCode = child.status
      record.signal = child.signal
      record.result = child.status === 0 && !child.error ? 'passed' : 'failed'
      record.reason = child.error
        ? (child.error.code === 'ETIMEDOUT' ? 'PROCESS_TIMEOUT' : 'PROCESS_LAUNCH_FAILED')
        : child.status === 0 ? '' : 'NONZERO_EXIT'
      if (child.error) record.result = 'blocked'
      fs.closeSync(fd); fd = undefined
      const stdout = stripVTControlCharacters(fs.readFileSync(log, 'utf8'))
      record.rawLogSha256 = hash(fs.readFileSync(log))
      // Public artifacts retain named test assertions and native structured
      // readbacks; avoid copying raw diagnostic payloads or project data.
      record.safeCounters = stdout.split(/\r?\n/).filter(line => /^\s*(?:Test Files|Tests|Duration|CHECK_RESULT|VERIFICATION_SUMMARY)\b/.test(line)).map(line => line.trim())
      record.errorCodes = uniq((stdout.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+){1,}\b/g) || []).filter(s => s.length < 100)).slice(0, 200)
      if (options.inspect) {
        const observation = options.inspect(stdout, record)
        if (!observation && record.result === 'passed') { record.result = 'failed'; record.reason = 'INCOMPLETE_RECEIPT' }
      }
    } catch (error) {
      // The failing operation's receipt is retained and independent steps continue.
      record.result = 'blocked'
      record.reason = /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'RECEIPT_OR_CANDIDATE_ERROR'
    } finally {
      if (fd !== undefined) fs.closeSync(fd)
      record.end = candidate()
      if (!same(record.end, initial)) { record.result = 'blocked'; record.reason = 'CANDIDATE_CHANGED'; record.drift = diag.workState(root,sha,diagnostic.files) }
      record.finishedAt = new Date().toISOString()
      publicReceipt(record)
    }
    // Do not run a second operation against a mutated source or a potentially
    // still-running desktop tree after a timeout.
    requireThat(same(record.end, initial), 'CANDIDATE_CHANGED')
    requireThat(record.reason !== 'PROCESS_TIMEOUT', 'TIMED_OUT_DESCENDANT_RISK')
    return record
  }
  const pnpm = (label, script, options) => command(label, 'pnpm', ['run', script], options)
  const test = (label, files, env = {}) => {
    const reportFile = path.join(rawRoot, label + '.vitest.json')
    return command(label, 'node', ['scripts/run-vitest.cjs','run','--maxWorkers=1','--minWorkers=1', ...files,
      '--reporter=default','--reporter=json', '--outputFile.json=' + reportFile], {
      env, timeout: 2_400_000, inspect() {
        if (!fs.existsSync(reportFile)) return false
        const report = assessTests(readJSON(reportFile), files, root)
        write(label + '.tests.json', { stamp, rawSha256: hash(fs.readFileSync(reportFile)), ...report })
        return report.valid
      }
    })
  }
  function getBuildManifest() {
    for (const name of noBypasses.slice(0, 2)) requireThat(!process.env[name], 'WRONG_BUILD_ROOT')
    checkCandidate()
    requireThat(buildRecord?.result === 'passed', 'NO_CURRENT_QA_BUILD')
    const build = path.join(root, 'out')
    requireThat(!fs.lstatSync(build).isSymbolicLink() && fs.realpathSync(build) === build, 'WRONG_BUILD_ROOT')
    const files = []
    function visit(dir) {
      for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
        const absolute = path.join(dir, file.name)
        requireThat(!file.isSymbolicLink(), 'SYMLINK_BUILD')
        if (file.isDirectory()) visit(absolute)
        else if (file.isFile()) files.push({ path: normalize(path.relative(build, absolute)), hash: hash(fs.readFileSync(absolute)) })
        else throw Error('UNKNOWN_BUILD_ARTIFACT')
      }
    }
    visit(build)
    const names = new Set(files.map(f => f.path))
    requireThat(['main/index.js','main/local-agent.js','main/agent-flow-desktop.js','preload/index.js','renderer/index.html'].every(f => names.has(f)), 'MISSING_BUILD_ENTRIES')
    return files.sort((a, b) => a.path.localeCompare(b.path))
  }
  let buildRecord, buildFiles
  try {
    for (const [label, script] of [['candidate-specs','verify:specs'],['candidate-log','verify:logging'],
      ['candidate-access','verify:agent-access'],['candidate-parity','guard:agent-parity']]) pnpm(label, script)
    test('baseline', m.primary)
    test('supplemental', additional)
    const mappedObservations = new Map()
    for (const label of ['baseline','supplemental']) {
      const filename = label + '.tests.json'
      const loc = path.join(publicRoot,filename)
      if (!fs.existsSync(loc)) continue
      const report = readJSON(loc)
      for (const suite of report.tests) {
        mappedObservations.set(suite.file,{ filename, status:suite.status, assertionCount:suite.assertions.length,
          invalidAssertions:suite.assertions.filter(a=>a.status!=='passed').length })
      }
    }
    write('mapped-tests.index.json',{stamp, sourceSha256:m.mappedFileListSha256,
      entries:m.mappedEvidenceFiles.map(file=>({file, receipt:mappedObservations.get(file)??null})),
      businessVerdict:'pending row review; filename coverage only'})
    const retryFiles = ['test/retry-transport-proof.node.mjs','test/retry-node-receiver.node.mjs','test/retry-observer-boundary.node.mjs']
    command('retry-node24','node24',['--experimental-transform-types','--import','./scripts/qa-paid-retry-loader.mjs',
      '--test','--test-reporter=tap',...retryFiles],{
      inspect(stdout) {
        const report=assessNode24Tap(stdout)
        write('retry-node24.counts.json',{stamp,runtime:isolateReceipt.node24Version,runtimeSha256:isolateReceipt.node24Sha256,layer:'standalone Node 24 loopback',
          fileHashes: Object.fromEntries(retryFiles.map(p=>[p,hash(fs.readFileSync(path.join(root,p)))])), ...report})
        return report.valid
      }
    })
    pnpm('contract','test:contract'); pnpm('lint','lint'); pnpm('types','typecheck')
    // The manual requires a freshly built QA edition before any desktop use.
    requireThat(!fs.existsSync(path.join(root, 'out')), 'PREEXISTING_BUILD_OUTPUT')
    buildRecord = pnpm('qa-build','build:qa',{env:{CANVAS_OWNER:'1'}})
    if (buildRecord.result === 'passed') {
      try { buildFiles = getBuildManifest(); write('qa-build-files.json', { stamp, edition:'personal QA', files:buildFiles }) }
      catch { buildFiles = undefined }
    }
    const rootProof = { label:'G09-negative-roots', stamp, start:initial, findings:[], exitCode:0, result:'passed' }
    for (const variable of noBypasses.slice(0, 2)) {
      process.env[variable] = path.join(isolationRoot, 'absent')
      try { getBuildManifest(); rootProof.exitCode=1; rootProof.result='failed' }
      catch (error) {
        rootProof.findings.push({ variable, refusedBeforeLaunch:error.message==='WRONG_BUILD_ROOT' })
        if (error.message !== 'WRONG_BUILD_ROOT') { rootProof.exitCode=1; rootProof.result='failed' }
      } finally { delete process.env[variable] }
    }
    publicReceipt({ ...rootProof, end:candidate() })
    const stillSameBuild = () => !!buildFiles && same(getBuildManifest(), buildFiles)
    const desktop = (label, script, opt = []) => {
      const env = { CANVAS_OWNER:'1' }
      const inspection = {
        env, precondition:stillSameBuild, timeout:1_200_000, inspect(_, record) {
          const files = native[label].filter(file=>fs.existsSync(file))
          for (const [index, file] of files.entries()) {
            write(label + '.native-' + index + '.json', { stamp, edition:'personal QA', rawSha256:hash(fs.readFileSync(file)),
              humanApproval:'not-performed', evidence:readJSON(file) })
          }
          record.buildUnchanged = stillSameBuild()
          record.nativeFixtureSourceSha256 = hash(fs.readFileSync(path.join(root, opt.length ? script : require(path.join(root,'package.json')).scripts[script].split(' ')[1])))
          if (!record.buildUnchanged || !fs.existsSync(native[label][0])) return false
          if(label==='desktop-v2-routing-extra'){
            if(files.length!==native[label].length)return false
            return nativeExtraPass(...native[label].map(readJSON))
          }
          return nativePass(label, readJSON(native[label][0]))
        }
      }
      if (opt.length) command(label, 'node', [script, ...opt], inspection)
      else pnpm(label, script, inspection)
    }
    desktop('desktop-adoption','acceptance:agent-flow-context-adoption')
    desktop('desktop-composite','acceptance:agent-composite-remediation')
    desktop('desktop-legacy','acceptance:agent-composite-legacy-runtime')
    desktop('desktop-graph','test:agent-flow-end-to-end-graph')
    desktop('desktop-v2-routing','scripts/test-agent-flow-capability-graph.cjs',['--v2-routing'])
    desktop('desktop-v2-routing-extra','scripts/test-agent-flow-capability-graph.cjs',['--v2-routing-extra'])
    // Full verify owns its QA rebuild and default production rebuild. Do not
    // run any source QA desktop script after it.
    const full = pnpm('full','verify',{env:{CANVAS_V2_CAPTURE_FULL:'1'},timeout:6_600_000, inspect(stdout) {
      const refs=[...stdout.matchAll(/^Verification evidence:\s*(.+?)\s*$/gm)]
      if(refs.length!==1) return false
      const reported=path.resolve(refs[0][1].trim())
      if(path.dirname(reported)!==path.join(root,'qa','verification') || !/^run-[A-Za-z0-9_-]+$/.test(path.basename(reported)))return false
      const status=readJSON(path.join(reported,'status.json'))
      const summary=readJSON(path.join(reported,'checks.json'))
      const wanted=require(path.join(root,'scripts/verification-plan.cjs')).steps.map(s=>s.script)
      write('full.verify.json',{stamp,status,summary,wanted,rawVerifyLogSha256:hash(fs.readFileSync(path.join(reported,'verify.log')))})
      const rawTests=path.join(reported,'private-full.vitest.json')
      const rawUi=path.join(reported,'qa','ui-checks.json')
      const tests=fs.existsSync(rawTests)?diag.failedTests(readJSON(rawTests),root,diagnostic.files,diagnostic.source):null
      const ui=fs.existsSync(rawUi)?diag.uiResults(readJSON(rawUi),diagnostic.files):null
      write('full.failures.json',{stamp,tests,ui,fullVitestSha256:tests?hash(fs.readFileSync(rawTests)):null,
        uiReportSha256:ui?hash(fs.readFileSync(rawUi)):null})
      return assessFull(status,summary,wanted) && !!tests?.failureCountMatches && tests.observedFailedTests===0 &&
        !!ui?.length && ui.every(s=>s.passed && s.attempts?.at(-1)===0 && s.script.path) &&
        summary.results.every(s=>s.transportEvidence?.attempted===true && s.transportEvidence.before?.matches===true &&
          s.transportEvidence.after?.matches===true && s.transportEvidence.childExit===0)
    }})
    command('work-diff','git',['diff','--check']); command('index-diff','git',['diff','--cached','--check'])
    checkCandidate()
    requireThat(full.label === 'full', 'FULL_GATE_NOT_RUN')
  } finally {
    const byLabel = new Map(receipts.map(r => [r.label, r]))
    const missing = planned.filter(label => !byLabel.has(label))
    const failed = receipts.filter(r=>r.result!=='passed'||r.exitCode!==0).map(r=>r.label)
    const success = !missing.length && !failed.length && same(initial, candidate())
    write('summary.json',{ stamp, sha, status:success?'command-gates-passed-only':'incomplete',
      missing, failed, receipts, businessAcceptance:'pending independent 418-row review; no human or paid provider approvals',
      evidenceLevels:'named automated tests; source QA Electron on hosted Windows; local deterministic fixtures; no installer/signing/customer verification' })
    if(!success) process.exitCode=1
  }
}
if (require.main === module) {
  try { main() } catch (error) {
    // Never emit uncontrolled raw diagnostic strings to a public Actions log.
    console.error(/^[A-Z0-9_]+$/.test(error.message) ? error.message : 'FOUNDATION_V2_DRIVER_BLOCKED')
    process.exitCode=1
  }
}
module.exports = { loadManifest, assessTests, assessNode24Tap, assessFull, nativePass, sanitizeObject }
