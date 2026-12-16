/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Same-work comparison: don't turn missing, invalid or mismatched measurements into gains.
const assert = require('node:assert/strict')
const { readFileSync, writeFileSync } = require('node:fs')
const { isDeepStrictEqual } = require('node:util')
const GESTURES = ['drag', 'pan', 'zoom']
const tolerance = (a, b, margin = 1) => Math.abs(a - b) <= margin

function median(values) {
  const xs = [...values].sort((a, b) => a - b)
  if (!xs.length) return null
  const half = Math.floor(xs.length / 2)
  return xs.length % 2 ? xs[half] : (xs[half - 1] + xs[half]) / 2
}
function summarize(rows, read) {
  const values = rows.map(read).filter(Number.isFinite)
  if (!values.length) return null
  return { n: values.length, median: median(values), min: Math.min(...values), max: Math.max(...values) }
}
function group(reports) {
  const rows = new Map()
  for (const report of reports) for (const result of report.results) {
    const key = result.scenario + ':' + result.count
    const samples = rows.get(key) ?? []
    samples.push(result)
    rows.set(key, samples)
  }
  return rows
}
function checkReports(reports) {
  const first = reports[0]
  assert.equal(first.schemaVersion, 1)
  assert.equal(first.benchmark, 'native-unpackaged-build-canvas-b0')
  const settings = ({ protocol, host, artifact }) => ({
    host, mode: artifact.mode, seed: protocol.seed, dpr: protocol.dpr, driver: protocol.driver,
    window: protocol.window, inputs: protocol.inputsPerGesture, hz: protocol.fixedScheduleHz,
    software: protocol.softwareRenderingRequested, tracing: protocol.tracingEnabled
  })
  for (const report of reports) {
    assert.equal(report.schemaVersion, first.schemaVersion)
    assert.equal(report.benchmark, first.benchmark)
    assert.deepEqual(settings(report), settings(first), 'incompatible measurement settings/host/build mode')
  }
}
function compare(base, candidate) {
  assert.ok(base.length && candidate.length, 'provide at least one baseline and candidate report')
  checkReports(base.concat(candidate))
  for (const reports of [base, candidate]) {
    assert.equal(new Set(reports.map(r => r.artifact.sha256)).size, 1, 'different binaries in one comparison arm')
    assert.equal(new Set(reports.map(r => r.createdAt + ':' + r.protocol.runLabel)).size, reports.length,
      'duplicate reports cannot inflate independent repeats')
  }
  assert.notEqual(base[0].artifact.sha256, candidate[0].artifact.sha256, 'identical binaries are not an optimization comparison')
  const arms = [group(base), group(candidate)]
  const comparisons = []
  for (const key of new Set([...arms[0].keys(), ...arms[1].keys()])) {
    const [left, right] = arms.map(arm => arm.get(key) ?? [])
    const all = [...left, ...right]
    const problems = []
    if (!left.length || !right.length) problems.push('missing arm')
    if (all.some(row => row.status !== 'passed')) problems.push('behavior failed')
    if (new Set(all.map(row => row.fixture.sha256)).size !== 1) problems.push('different graph fixture')
    const origin = all.find(r => r.status === 'passed')
    for (const row of all.filter(r => r.status === 'passed')) {
      const a = row.initialSurface
      const b = origin.initialSurface
      if (!isDeepStrictEqual(a.cssViewport, b.cssViewport) ||
          !isDeepStrictEqual(a.visibleCardIds, b.visibleCardIds) ||
          !isDeepStrictEqual(a.viewport, b.viewport) ||
          [a.anchor, a.reference].some((box, i) => ['x', 'y', 'width', 'height'].some(axis =>
            !tolerance(box[axis], [b.anchor, b.reference][i][axis]))) ||
          !isDeepStrictEqual(row.runtime, origin.runtime)) {
        problems.push('different visible scene, viewport, renderer or GPU')
        break
      }
    }
    const actions = {}
    for (const name of GESTURES) {
      const clean = arms => arms.filter(r => r.status === 'passed').map(r => r.actions[name])
      const a = clean(left), b = clean(right)
      const points = [...a, ...b].map(s => s.facts?.point)
      const fixedPoint = points.every(p => p && points[0] && tolerance(p.x, points[0].x) && tolerance(p.y, points[0].y))
      const notes = [...problems]
      if (!fixedPoint) notes.push('different interaction target')
      const effects = [...a, ...b].map(s => s.facts)
      if (effects.some(s => ['dx', 'dy', 'refDx', 'refDy', 'zoom'].some(field =>
        Number.isFinite(s[field]) !== Number.isFinite(effects[0]?.[field]) ||
        (Number.isFinite(s[field]) && !tolerance(s[field], effects[0][field], field === 'zoom' ? 0.015 : 4)))))
        notes.push('different measured movement or zoom amplitude')
      if (left.length < 7 || right.length < 7) notes.push('exploratory: fewer than 7 independent trials per arm')
      if ([...a, ...b].some(r => !r.acceptedForComparison)) notes.push('exploratory: insufficient frame/input samples or schedule missed')
      const stats = (rows) => ({
        p95FrameMs: summarize(rows, x => x.p95Ms), p99FrameMs: summarize(rows, x => x.p99Ms),
        eventToNextRafP95Ms: summarize(rows, x => x.eventToNextRafP95Ms),
        trustedInputCount: summarize(rows, x => x.trustedInputCount),
        fps: summarize(rows, x => x.avgFps),
        handledInputHz: summarize(rows, x => x.handledInputHz),
        maxPauseMs: summarize(rows, x => x.maxMs)
      })
      const baseline = stats(a), candidate = stats(b)
      actions[name] = { notes, baseline, candidate, comparable: notes.length === 0,
        frameP95BaselineOverCandidate: notes.length === 0 && candidate.p95FrameMs?.median > 0
          ? baseline.p95FrameMs.median / candidate.p95FrameMs.median : null }
    }
    comparisons.push({
      key, n: [left.length, right.length], failed: all.filter(r => r.status !== 'passed').map(r => ({
        phase: r.phase, error: r.error
      })),
      problems, actions,
      openMs: [left, right].map(rows => summarize(rows, r => r.status === 'passed' ? r.firstInteractiveMs : null)),
      saveIpcMs: [left, right].map(rows => summarize(rows, r => r.status === 'passed' ? r.asyncSave.ms : null))
    })
  }
  return { scope: 'valid matched camera workload only; not absolute rendering-quality or cross-device proof',
    baseline: base[0].artifact.sha256, candidate: candidate[0].artifact.sha256,
    chronologicalRuns: [...base.map(r => [r.createdAt, 'A', r.protocol.runLabel]),
      ...candidate.map(r => [r.createdAt, 'B', r.protocol.runLabel])].sort((a, b) => a[0].localeCompare(b[0])),
    comparisons }
}

if (require.main === module) {
  try {
    const arms = { '--baseline': [], '--candidate': [] }
    let out
    for (let i = 2; i < process.argv.length; i += 2) {
      const [flag, value] = process.argv.slice(i, i + 2)
      assert.ok(value && (flag === '--out' || flag in arms), 'expected repeated --baseline/--candidate FILE [--out FILE]')
      if (flag === '--out') out = value
      else arms[flag].push(JSON.parse(readFileSync(value, 'utf8')))
    }
    const result = compare(arms['--baseline'], arms['--candidate'])
    const json = JSON.stringify(result, null, 2) + '\n'
    if (out) writeFileSync(out, json)
    else process.stdout.write(json)
    if (result.comparisons.some(row => row.problems.length || row.failed.length)) process.exitCode = 1
  } catch (error) { process.stderr.write(String(error?.stack ?? error) + '\n'); process.exitCode = 2 }
}
module.exports = { compare, median }
