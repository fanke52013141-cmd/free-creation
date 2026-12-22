// Runs against only the isolated, network-blocked Playwright demo created by test-browser-official-flows.cjs.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
module.exports = async function runOfficialStoryFlow(page, id, ids) {
  const temp =
    id === 'official-shot-first-frames-v1'
      ? await fs.mkdtemp(path.join(os.tmpdir(), 'official-story-png-'))
      : undefined
  try {
    if (temp) {
      await page.exposeFunction('officialPinPng', async (projectId, mediaId, dataUri) => {
        assert.equal(projectId, 'demo')
        assert.match(mediaId, /^[a-zA-Z0-9-]{1,80}$/)
        assert.match(dataUri, /^data:image\/png;base64,[a-zA-Z0-9+/=]{1,8192}$/)
        const bytes = Buffer.from(dataUri.slice(dataUri.indexOf(',') + 1), 'base64')
        assert.ok(bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))
        const rel = 'projects/' + projectId + '/media/' + mediaId + '.png'
        const file = path.join(temp, rel)
        await fs.mkdir(path.dirname(file), { recursive: true })
        await fs.writeFile(file, bytes, { flag: 'wx' })
        assert.deepEqual(await fs.readFile(file), bytes)
        return rel
      })
    }
    const result = await page.evaluate(
      async ({ id, ids }) => {
        const r = window.officialQA,
          ed = r.ed
        const nodes = r.derive().nodes.filter((n) => ids.includes(n.id))
        const rows = [
          {
            id: 'S01',
            scene: '孩子低头，观众只见手机背壳',
            camera: '正面中近景',
            duration: '3s',
            dialogue: '',
            assetIds: ['hero']
          },
          {
            id: 'S02',
            scene: '从肩后看屏幕',
            camera: '过肩特写',
            duration: '2s',
            dialogue: '',
            assetIds: ['phone']
          }
        ]
        const board = nodes.find((n) => n.type === 'storyboard').id
        if (id === 'official-script-storyboard-v1') {
          const text = nodes.find((n) => n.type === 'text').id,
            events = new Set(),
            calls = []
          const gateway = window.api.gateway,
            oldStart = gateway.chatStart,
            oldEvent = gateway.onEvent
          try {
            gateway.onEvent = (cb) => {
              events.add(cb)
              return () => events.delete(cb)
            }
            gateway.chatStart = async (q) => {
              const taskId = 'qa-story-' + crypto.randomUUID()
              calls.push({
                provider: q.providerId,
                source: q.messages.at(-1)?.content,
                mode: q.nodeAgent?.mode
              })
              setTimeout(() => {
                for (const cb of events) {
                  cb({ kind: 'chat-delta', taskId, text: JSON.stringify({ shots: rows }) })
                  cb({ kind: 'chat-done', taskId })
                }
              }, 0)
              return { ok: true, data: { taskId } }
            }
            ed.updateShape({
              id: text,
              type: 'node-card',
              props: { text: '孩子低头看手机，切到过肩镜头。' }
            })
            const outcome = await r.run(ids),
              emitted = JSON.parse(ed.getShape(board).props.text)
            return {
              outcome,
              calls,
              ids: emitted.shots.map((s) => s.id),
              cameras: emitted.shots.map((s) => s.camera)
            }
          } finally {
            gateway.chatStart = oldStart
            gateway.onEvent = oldEvent
          }
        }
        const loop = nodes.find((n) => n.type === 'iterate').id
        const hero = await r.make('darkblue'),
          phone = await r.make('lightblue')
        // The browser adapter stores data URIs; restore the desktop's actual on-disk
        // project catalog contract only for these two images. Do not weaken the guard.
        const files = new Map()
        for (const m of [hero, phone])
          files.set(m.id, await window.officialPinPng(r.p.id, m.id, m.path))
        const listMedia = window.api.listMedia
        window.api.listMedia = async (p) => {
          const existing = await listMedia(p)
          return p === r.p.id && existing.ok
            ? {
                ...existing,
                data: existing.data.map((m) =>
                  files.has(m.id) ? { ...m, path: files.get(m.id) } : m
                )
              }
            : existing
        }
        try {
          const pin = (m, assetId) => [{ mediaId: m.id, assetId, role: '实际参考图' }]
          const start = r.calls.length
          ed.updateShape({
            id: board,
            type: 'node-card',
            props: { text: JSON.stringify({ shots: rows }) },
            meta: { storyboardFrameRefs: { S01: pin(hero, 'hero') } }
          })
          const items = () =>
            JSON.parse(ed.getShape(loop).meta.nodeResult).items.map((s) => [
              s.source.itemId,
              s.status
            ])
          await r.run(ids)
          const first = items(),
            count1 = r.calls.length - start
          const errors = JSON.parse(ed.getShape(loop).meta.nodeResult).items.map((s) => ({
            id: s.source.itemId,
            error: s.error
          }))
          ed.updateShape({
            id: board,
            type: 'node-card',
            meta: { storyboardFrameRefs: { S01: pin(hero, 'hero'), S02: pin(phone, 'phone') } }
          })
          await r.run(ids)
          const second = items(),
            count2 = r.calls.length - start
          await r.run(ids)
          return {
            first,
            second,
            errors,
            last: items(),
            count1,
            count2,
            count3: r.calls.length - start,
            refs: r.calls.slice(start).map((c) => c.refs),
            expected: [[hero.id], [phone.id]]
          }
        } finally {
          window.api.listMedia = listMedia
        }
      },
      { id, ids }
    )
    if (id === 'official-script-storyboard-v1') {
      assert.equal(result.outcome, 'completed')
      assert.deepEqual(result.calls, [
        { provider: 'qa-text', source: '孩子低头看手机，切到过肩镜头。', mode: 'json' }
      ])
      assert.deepEqual(result.ids, ['S01', 'S02'])
      assert.deepEqual(result.cameras, ['正面中近景', '过肩特写'])
    } else {
      assert.deepEqual(
        result.first,
        [
          ['S01', 'done'],
          ['S02', 'failed']
        ],
        JSON.stringify(result.errors)
      )
      assert.match(result.errors[1].error, /未绑定指定资产：phone/)
      assert.deepEqual(result.second, [
        ['S01', 'reused'],
        ['S02', 'done']
      ])
      assert.deepEqual(result.last, [
        ['S01', 'reused'],
        ['S02', 'reused']
      ])
      assert.deepEqual([result.count1, result.count2, result.count3], [1, 2, 2])
      assert.deepEqual(result.refs, result.expected)
    }
    console.log('OFFICIAL_STORY_RUNTIME_OK', id)
  } finally {
    if (temp) {
      await fs.rm(temp, { recursive: true, force: true })
    }
  }
}
