// L1: actual Chromium/production React + synthetic, read-counted host. Not native/human/model evidence.
const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os'),
  assert = require('node:assert/strict')
const { createRequire } = require('node:module'),
  { chromium } = require('playwright')
const root = path.resolve(__dirname, '../..'),
  out = path.resolve(
    process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'stage-revision-ui-'))
  )
async function main() {
  fs.mkdirSync(out, { recursive: true })
  const build = createRequire(require.resolve('vite/package.json'))('esbuild')
  const result = await build.build({
    entryPoints: [path.join(root, 'test/harness/agent-flow/stage-revision-ui/renderer.tsx')],
    outdir: 'unused',
    write: false,
    bundle: true,
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    tsconfig: path.join(root, 'tsconfig.web.json')
  })
  const js = result.outputFiles.find((f) => f.path.endsWith('.js')).text,
    css = result.outputFiles.find((f) => f.path.endsWith('.css')).text
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || undefined,
    args: ['--disable-dev-shm-usage', '--no-sandbox']
  })
  try {
    for (const [w, h, z] of [
      [1366, 768, 1],
      [1366, 768, 1.25],
      [1920, 1080, 1],
      [680, 700, 1]
    ]) {
      const ctx = await browser.newContext({
        viewport: { width: Math.floor(w / z), height: Math.floor(h / z) },
        deviceScaleFactor: z
      })
      try {
        const page = await ctx.newPage()
        page.setDefaultTimeout(11000)
        const errors = []
        page.on('pageerror', (e) => errors.push(e.message))
        const filename = path.join(out, 'fixture.html')
        fs.writeFileSync(
          filename,
          '<!doctype html><html lang=zh><meta charset=utf-8><style>:root{--card:#171b22;--txt:#edf0f4;--canvas-raised-surface:#242b34;--accent:#83cfc4;--node-edge:#536170;--line:#48505a;--border:#48505a;--control-hover:#303a46;color-scheme:dark}body{margin:0;background:var(--card);color:var(--txt);font:14px sans-serif}button{font:inherit}</style><style>' +
            css +
            '</style><div id=root></div>'
        )
        await page.goto('file://' + filename)
        await page.evaluate((scenario) => {
          let receipt = null,
            pending = null
          const byId = new Map()
          const hist = scenario === 'history'
          const state = (window.fixtureRevision = {
            formal: hist
              ? { versionId: 'v2', text: '银色月亮' }
              : { versionId: 'v1', text: '橙色星标' },
            originalContinue: 0
          })
          const fail = (code) => ({ ok: false, error: { message: code, code } })
          const clones = new Map()

          const seen = {
            unchanged: false,
            json: false,
            stale: false,
            projectionConflict: false,
            preview: 0,
            apply: 0,
            cancel: 0,
            recover: 0,
            inspect: 0,
            paid: 0,
            reruns: 0,
            failApplyReply: false,
            failPreviewReply: false,
            malformedExactInspect: false,
            failRecoverReply: false,
            prePublicationConflict: false,
            historyEnvelope: false,
            cloneWrites: 0,
            cloneCalls: 0,
            denied: false,
            invalid: false,
            historyReads: 0
          }
          const ok = (data) => ({ ok: true, data: structuredClone(data) })
          window.counters = seen
          window.api = {
            flowStageDiscuss: async () => {
              seen.paid++
              throw Error('unexpected model call')
            },
            flowRework: async () => {
              seen.reruns++
              throw Error('unexpected rebuild')
            },
            flowRunNext: async () => {
              seen.reruns++
              throw Error('unexpected dispatch')
            },
            flowStageListRevisionHistory: async (q) => {
              seen.historyReads++
              if (q.branchId !== 'A' || seen.denied) return fail('WORKSPACE_FORBIDDEN')
              return ok({
                versions: [{ versionId: 'v1', taskId: 'task-1', kind: 'text', acceptedAt: 1 }]
              })
            },
            flowStageCloneRevisionHistory: async (q) => {
              seen.cloneCalls++
              if (
                q.historyVersionId !== 'v1' ||
                q.branchId !== 'A' ||
                q.projectId !== 'project-a' ||
                q.stageKey !== 'role' ||
                q.expectedRevision !== 3 ||
                Object.keys(q).sort().join(',') !==
                  'branchId,coordinatorId,expectedRevision,historyVersionId,identity,nodeId,operationId,projectId,stageKey'
              )
                throw Error('unexpected history source')
              if (seen.denied) return fail('WORKSPACE_FORBIDDEN')
              if (!clones.has(q.operationId)) {
                seen.cloneWrites++
                state.historical = {
                  branchId: 'H',
                  revision: 1,
                  name: '从历史版试写',
                  archived: false,
                  savedAt: 1,
                  parentBranchId: null,
                  forkSeq: null,
                  mode: 'selection',
                  turns: [],
                  input: '',
                  draft: '橙色星标'
                }
                clones.set(q.operationId, { branchId: 'H', revision: 1, savedAt: 1 })
                if (seen.historyEnvelope) return fail('STORAGE_UNAVAILABLE')
                throw Error('模拟新稿已存但未收到回执')
              }
              return ok(clones.get(q.operationId))
            },
            flowStagePreviewAdoption: async (q) => {
              seen.preview++
              if (seen.unchanged) return ok({ state: 'unchanged' })
              if (seen.invalid) return fail('FLOW_STAGE_REVISION_INVALID_DRAFT')
              if (
                hist &&
                (q.branchId !== 'H' || q.baseVersionId !== 'v2' || q.expectedRevision !== 1)
              )
                throw Error('history must be adopted against V2')
              pending = hist ? '橙色星标' : '银色月亮'
              receipt = {
                revisionId: q.operationId,
                stageKey: 'role',
                affected: ['board'],
                retained: ['script', 'scene', 'prop'],
                expiresAt: Date.now() + 60000,
                cost: 'none',
                route: scenario === 'waiting' ? 'current_gate' : 'revision',
                state: 'previewed'
              }
              byId.set(receipt.revisionId, receipt)
              if (seen.failPreviewReply) {
                seen.failPreviewReply = false
                throw Error('模拟预览已保存但未收到回执')
              }
              return ok({
                ...receipt,
                before: seen.json
                  ? { kind: 'json', data: { color: 'orange' } }
                  : { kind: 'text', text: state.formal.text },
                after: seen.json
                  ? { kind: 'json', data: { color: 'silver' } }
                  : { kind: 'text', text: pending }
              })
            },
            flowStageInspectAdoption: async (q) => {
              seen.inspect++
              if (q.revisionId && seen.malformedExactInspect) {
                seen.malformedExactInspect = false
                return ok(null)
              }
              return ok(
                q.revisionId
                  ? byId.get(q.revisionId) ?? null
                  : receipt && ['previewed', 'decision_saved', 'published'].includes(receipt.state)
                    ? receipt
                    : null
              )
            },
            flowStageApplyAdoption: async (q) => {
              if (
                Object.keys(q).sort().join(',') !== 'projectId,revisionId' ||
                q.revisionId !== receipt.revisionId
              )
                throw Error('unexpected decision input')
              seen.apply++
              receipt.state = 'decision_saved'
              if (seen.failApplyReply) {
                seen.failApplyReply = false
                throw Error('模拟丢回执')
              }
              return ok(receipt)
            },
            flowStageRecoverAdoption: async (q) => {
              if (
                q.revisionId !== receipt.revisionId ||
                !['decision_saved', 'published'].includes(receipt.state)
              )
                throw Error('wrong recovery')
              seen.recover++
              if (scenario === 'waiting' && state.originalContinue === 0) throw Error('original gate not continued')
              if (seen.prePublicationConflict) return fail('FLOW_STAGE_REVISION_PROJECTION_CONFLICT')
              if (seen.projectionConflict) {
                receipt.state = 'published'
                receipt.versionId = 'v2'
                return fail('FLOW_STAGE_REVISION_PROJECTION_CONFLICT')
              }
              receipt.state = 'projected'
              receipt.versionId = hist ? 'v3' : 'v2'
              state.formal = { versionId: receipt.versionId, text: pending }
              if (seen.failRecoverReply) {
                seen.failRecoverReply = false
                throw Error('模拟同步已完成但未收到回执')
              }
              return ok(receipt)
            },
            flowStageCancelAdoption: async () => {
              seen.cancel++
              receipt.state = receipt.state === 'decision_saved' ? 'withdrawn' : 'cancelled'
              return ok(receipt)
            }
          }
        }, process.env.D4_UI_CASE || 'base')
        await page.addScriptTag({ content: js })
        if (w / z <= 900)
          await page
            .getByRole('button', { name: '稿件', exact: true })
            .or(page.getByRole('button', { name: '成果', exact: true }))
            .first()
            .click()
        if (process.env.D4_UI_CASE === 'history') {
          const hist = page.getByRole('button', { name: '查看正式历史', exact: true })
          await page.evaluate(() => (window.counters.denied = true))
          await hist.click()
          await page.getByText('此操作没有当前有效的访问许可。').waitFor()
          assert.equal(await page.getByRole('combobox', { name: '选择历史正式版本' }).count(), 0)
          await page.evaluate(() => (window.counters.denied = false))
          await hist.click()
          if (process.env.D4_UI_HISTORY_ENVELOPE === '1')
            await page.evaluate(() => (window.counters.historyEnvelope = true))
          const select = page.getByRole('combobox', { name: '选择历史正式版本' })
          await select.selectOption('v1')
          assert.equal(
            await page.getByRole('button', { name: '从历史版新建试稿' }).isEnabled(),
            true
          )
          await page.screenshot({
            path: path.join(out, 'history-' + w + '-' + h + '-' + z + '.png')
          })
          await page.getByRole('button', { name: '从历史版新建试稿' }).click()
          await page.getByRole('button', { name: '核对同一次新建' }).click()
          if (w / z <= 900) await page.getByRole('button', { name: '成果', exact: true }).click()
          await page.getByText('试稿不会替换正式交付，也不会自行更新下游。').waitFor()
          const form = page.getByTestId('current-formal')
          assert.equal(await form.textContent(), '银色月亮 · v2')
          assert.deepEqual(
            await page.evaluate(() => [
              window.counters.cloneWrites,
              window.counters.cloneCalls,
              window.counters.apply,
              window.counters.recover
            ]),
            [1, 2, 0, 0]
          )
          const launch = page.getByRole('button', { name: '采用新版', exact: true })
          await launch.click()
          const review = page.getByRole('dialog', { name: '采用新版：核对差异' })
          await review.getByText('银色月亮', { exact: true }).waitFor()
          await review.getByText('橙色星标', { exact: true }).waitFor()
          await review.getByRole('button', { name: '前往桌面确认' }).click()
          await page.getByText('决定已保存，待继续', { exact: true }).waitFor()
          assert.equal(await form.textContent(), '银色月亮 · v2')
          await page.getByRole('button', { name: '继续本次采用' }).click()
          await page.getByText('橙色星标 · v3', { exact: true }).waitFor()
          const counters = await page.evaluate(() => window.counters)
          assert.equal(counters.paid + counters.reruns, 0)
          assert.deepEqual(errors, [])
          console.log(
            JSON.stringify({
              case: 'U11 L1 history clone V1 against V2 -> V3, metadata-only clone contract',
              w,
              h,
              z,
              counters
            })
          )
          continue
        }
        if (process.env.D4_UI_CASE === 'malformed-receipt') {
          const launch = page.getByRole('button', { name: '采用新版', exact: true })
          const review = page.getByRole('dialog', { name: '采用新版：核对差异' })
          const check = page.getByRole('button', { name: '核对原回执' })
          await launch.click()
          await review.getByRole('button', { name: '前往桌面确认' }).click()
          await page.getByText('决定已保存，待继续', { exact: true }).waitFor()
          await page.evaluate(() => {
            window.counters.failRecoverReply = true
            window.counters.malformedExactInspect = true
          })
          await page.getByRole('button', { name: '继续本次采用' }).click()
          await check.click()
          await page.waitForFunction(() =>
            !window.counters.malformedExactInspect &&
            [...document.querySelectorAll('button')].some(b =>
              !b.disabled && ['核对原回执', '采用新版'].includes(b.textContent)
            ))
          assert.equal(await launch.isEnabled(), false, 'exact accepted intent cannot be forgotten on a null receipt')
          await check.click()
          await page.getByText('银色月亮 · v2', { exact: true }).waitFor()
          const counters = await page.evaluate(() => window.counters)
          assert.equal(counters.recover, 1)
          assert.equal(counters.apply, 1)
          assert.equal(counters.paid + counters.reruns, 0)
          assert.deepEqual(errors, [])
          console.log(JSON.stringify({ case: 'malformed exact receipt fails closed, explicit readback only', w, h, z, counters }))
          continue
        }
        if (process.env.D4_UI_CASE === 'receipt-recovery') {
          const launch = page.getByRole('button', { name: '采用新版', exact: true })
          const dialog = page.getByRole('dialog', { name: '采用新版：核对差异' })
          const form = page.getByTestId('current-formal')
          const check = page.getByRole('button', { name: '核对原回执' })
          await launch.click()
          await dialog.getByRole('button', { name: '前往桌面确认' }).click()
          await page.getByText('决定已保存，待继续', { exact: true }).waitFor()
          await page.evaluate(() => (window.counters.prePublicationConflict = true))
          await page.getByRole('button', { name: '继续本次采用' }).click()
          await check.waitFor()
          assert.equal(await page.getByRole('alert').filter({ hasText: '新版已保存' }).count(), 0,
            'B前CAS冲突不能称新版已保存')
          assert.equal(await form.textContent(), '橙色星标 · v1')
          await check.click()
          await page.getByText('决定已保存，待继续', { exact: true }).waitFor()
          await page.getByRole('button', { name: '撤销未发布决定' }).click()
          await page.getByText('已撤销未发布决定，原正式稿保留', { exact: true }).waitFor()
          assert.equal(await form.textContent(), '橙色星标 · v1')
          // The next preview is already durable but its reply is lost. Inspect must locate
          // this request rather than the earlier, withdrawn request on the same stage.
          await page.evaluate(() => {
            window.counters.prePublicationConflict = false
            window.counters.failPreviewReply = true
          })
          await launch.click()
          await check.click()
          await page.getByText('已生成预览，尚未采用', { exact: true }).waitFor()
          await page.getByRole('button', { name: '取消旧预览' }).click()
          // A completed B projection with a missing result is read only: one explicit recovery,
          // no second publication nor second approval; the authoritative formal pane re-reads.
          await launch.click()
          await dialog.getByRole('button', { name: '前往桌面确认' }).click()
          await page.getByText('决定已保存，待继续', { exact: true }).waitFor()
          await page.evaluate(() => (window.counters.failRecoverReply = true))
          await page.getByRole('button', { name: '继续本次采用' }).click()
          await check.click()
          await page.getByText('正式版本已更新', { exact: true }).waitFor()
          await page.getByText('银色月亮 · v2', { exact: true }).waitFor()
          const counters = await page.evaluate(() => window.counters)
          assert.equal(counters.apply, 2)
          assert.equal(counters.recover, 2)
          assert.equal(counters.paid + counters.reruns, 0)
          assert.deepEqual(errors, [])
          await page.screenshot({ path: path.join(out, 'receipt-recovery-' + w + '-' + h + '-' + z + '.png') })
          console.log(JSON.stringify({ case: 'pre-B CAS conflict, withdrawn, lost preview and lost projected receipt', w, h, z, counters }))
          continue
        }
        if (process.env.D4_UI_CASE === 'extra') {
          const launch = page.getByRole('button', { name: '采用新版', exact: true })
          await page.evaluate(() => (window.counters.unchanged = true))
          await launch.click()
          await page.getByText('内容没有变化，未创建新版本。').waitFor()
          assert.equal(await page.evaluate(() => window.counters.apply), 0)
          await page.evaluate(() => {
            window.counters.unchanged = false
            window.counters.json = true
          })
          await launch.click()
          const review = page.getByRole('dialog', { name: '采用新版：核对差异' })
          await review.locator('pre').filter({ hasText: '"color": "silver"' }).waitFor()
          await review.getByRole('button', { name: '前往桌面确认' }).click()
          await page.getByText('决定已保存，待继续', { exact: true }).waitFor()
          await page.evaluate(() => (window.counters.projectionConflict = true))
          await page.getByRole('button', { name: '继续本次采用' }).click()
          await page
            .getByText('画布另有修改，未确认本次发布或同步。请先核对原回执；不要重新采用或生成。')
            .waitFor()
          assert.equal(await page.getByText('正式版本已更新', { exact: true }).count(), 0)
          await page.getByRole('button', { name: '核对原回执' }).click()
          await page.getByText('已发布，待同步到画布', { exact: true }).waitFor()
          await page.evaluate(() => (window.counters.projectionConflict = false))
          await page.getByRole('button', { name: '同步已发布版本' }).click()
          await page.getByText('正式版本已更新', { exact: true }).waitFor()
          const counters = await page.evaluate(() => window.counters)
          assert.equal(counters.apply, 1)
          assert.equal(counters.recover, 2)
          assert.equal(counters.paid + counters.reruns, 0)
          assert.deepEqual(errors, [])
          console.log(
            JSON.stringify({
              case: 'JSON + equal + B persisted projection conflict + read + replay only',
              w,
              h,
              z,
              counters
            })
          )
          continue
        }
        if (process.env.D4_UI_CASE === 'waiting') {
          const launch = page.getByRole('button', { name: '采用新版', exact: true })
          await page.evaluate(() => (window.counters.invalid = true))
          await launch.click()
          await page.getByText('试稿不符合当前输出合同。请修改文字或 JSON 后再预览。').waitFor()
          assert.equal(await launch.isEnabled(), true)
          await page.evaluate(() => (window.counters.invalid = false))
          await launch.click()
          const review = page.getByRole('dialog', { name: '采用新版：核对差异' })
          await review.getByRole('button', { name: '前往桌面确认' }).click()
          await page.getByText('决定已保存，待继续', { exact: true }).waitFor()
          assert.equal(await page.getByRole('button', { name: '继续本次采用' }).count(), 0)
          assert.equal(await page.getByRole('button', { name: '撤销未发布决定' }).count(), 0)
          assert.equal(await page.evaluate(() => window.fixtureRevision.originalContinue), 0)
          await page.getByRole('button', { name: '继续所属流程' }).click()
          assert.equal(await page.evaluate(() => window.fixtureRevision.originalContinue), 1)
          const counters = await page.evaluate(() => window.counters)
          assert.equal(counters.recover + counters.paid + counters.reruns, 0)
          // This is an explicit observation of an already consumed original gate, not
          // a second continuation, approval, publication or provider request.
          await page.getByRole('button', { name: '核对所属流程状态' }).click()
          await page.getByText('正式版本已更新', { exact: true }).waitFor()
          const observed = await page.evaluate(() => window.counters)
          assert.equal(observed.recover, 1)
          assert.equal(observed.apply, 1)
          assert.equal(observed.paid + observed.reruns, 0)
          assert.equal(await page.evaluate(() => window.fixtureRevision.originalContinue), 1)
          assert.deepEqual(errors, [])
          console.log(
            JSON.stringify({ case: 'current gate and declared invalid draft, explicit observe-only reconciliation', w, h, z, counters: observed })
          )
          continue
        }
        const preview = page.getByRole('button', { name: '采用新版', exact: true })
        await preview.click()
        const dialog = page.getByRole('dialog', { name: '采用新版：核对差异' })
        await dialog.getByText('橙色星标', { exact: true }).waitFor()
        await dialog.getByText('银色月亮', { exact: true }).waitFor()
        await dialog.getByText('分镜汇总', { exact: true }).waitFor()
        await dialog.getByText('场景', { exact: true }).waitFor()
        assert.equal(await page.evaluate(() => window.counters.apply), 0)
        await page.screenshot({
          path: path.join(out, 'adoption-' + w + '-' + h + '-' + z + '.png')
        })
        await page.keyboard.press('Escape')
        await dialog.waitFor({ state: 'hidden' })
        assert.equal(await page.evaluate(() => window.counters.cancel), 1)
        assert.equal(await page.evaluate(() => document.activeElement?.textContent), '采用新版')
        await preview.click()
        await page.evaluate(() => {
          window.counters.failApplyReply = true
        })
        await dialog.getByRole('button', { name: '前往桌面确认' }).click()
        await page.getByRole('button', { name: '核对原回执' }).click()
        await page.getByText('决定已保存，待继续', { exact: true }).waitFor()
        assert.equal(await page.evaluate(() => window.counters.apply), 1)
        assert.equal(await page.evaluate(() => window.counters.recover), 0)
        await page.keyboard.press('Escape')
        await page.getByRole('button', { name: '重开工作台' }).click()
        if (w / z <= 900)
          await page
            .getByRole('button', { name: '稿件', exact: true })
            .or(page.getByRole('button', { name: '成果', exact: true }))
            .first()
            .click()
        await page.getByText('决定已保存，待继续', { exact: true }).waitFor()
        await page.getByRole('button', { name: '继续本次采用' }).click()
        await page.getByText('正式版本已更新', { exact: true }).waitFor()
        const counters = await page.evaluate(() => window.counters)
        assert.equal(counters.recover, 1)
        assert.equal(counters.apply, 1)
        assert.equal(counters.paid, 0)
        assert.equal(counters.reruns, 0)
        assert.deepEqual(errors, [])
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
          true
        )
        console.log(JSON.stringify({ w, h, z, counters, errors, level: 'L1 synthetic host only' }))
      } finally {
        await ctx.close()
      }
    }
  } finally {
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
