import { expect, it } from 'vitest'
import { storyboardTemplateText } from '@shared/engine/storyboard-template-text'
import { parseStoryboardData } from '@shared/engine/helpers'
import { firstFrameItems, firstFrameInjections } from '@shared/engine/storyboard-frames'

const src = { nodeId: 'loop', portId: 'out-item', runId: 'run' }
it('exports obligations, not project media; missing references do not downgrade to generation', () => {
  const text = JSON.stringify({
    shots: [{ scene: '湖面', camera: '远景' }],
    boards: [{ id: 'board-A' }],
    titles: { scene: '场景' }
  })
  const id = parseStoryboardData(JSON.parse(text))!.shots[0].id
  const pins = [
    {
      role: '角色',
      mediaId: 'private-001',
      resourceId: 'private-source',
      revisionId: 'private-version'
    }
  ]
  const out = storyboardTemplateText(text, { [id]: pins })
  expect(out).not.toContain('private')
  const data = JSON.parse(out)
  expect(data.boards).toEqual([{ id: 'board-A' }])
  expect(data.shots[0].id).toBe(id)
  const content = firstFrameItems(data.shots)[0]
  expect(() => firstFrameInjections(content, 'p', [], src, 0)).toThrow('未绑定指定资产：角色-1')
})
it('retains every binding when two pictures share an authored asset role; existing required IDs are not duplicated', () => {
  const text = JSON.stringify([{ id: 'S1', assetIds: ['hero', '角色-2'], scene: '湖面' }])
  const pins = {
    S1: [
      { assetId: 'hero', role: '角色', mediaId: 'a' },
      { assetId: 'hero', role: '角色', mediaId: 'b' },
      { assetId: '角色-2', role: '角色', mediaId: 'c' }
    ]
  }
  expect(JSON.parse(storyboardTemplateText(text, pins))[0].assetIds).toEqual([
    'hero',
    '角色-2',
    '角色-2-'
  ])
  expect(storyboardTemplateText(text, { S1: [pins.S1[0]] })).toBe(text)
})
