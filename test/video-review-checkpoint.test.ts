// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assertVideoReviewReopen,
  negativeReviewCheckpoint,
  videoReviewSurfaceProbe
} from './harness/agent-flow/video-review-checkpoint'

const projectId = 'isolated-review'
const probe = (): string => window.eval(videoReviewSurfaceProbe(projectId))
const mount = (owner: string): HTMLElement => {
  document.body.innerHTML =
    '<main data-local-agent-project="' +
    owner +
    '"><div id="editor"><div class="tl-canvas"></div></div></main>'
  return document.querySelector<HTMLElement>('#editor')!
}
afterEach(() => {
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

describe('sampled video: owned canvas and two-process receipt', () => {
  it('waits for the real editor, not a DOM-only marker or an unrelated stale editor', () => {
    const live = mount(projectId)
    expect(probe()).toBe('MOUNTING')
    vi.stubGlobal('__canvasEditor', { getContainer: () => document.createElement('div') })
    expect(probe()).toBe('MOUNTING')
    vi.stubGlobal('__canvasEditor', { getContainer: () => live })
    expect(probe()).toBe('READY')
  })
  it('reports an unrelated project and does not operate on its editor', () => {
    const other = mount('different-project')
    vi.stubGlobal('__canvasEditor', { getContainer: () => other })
    expect(probe()).toBe('WRONG_PROJECT')
  })
  it.each([
    ['<main class="boot-screen-error"></main>', 'BOOT_FAILED'],
    ['<div role="dialog" aria-label="检测到未保存副本"></div>', 'RECOVERY_REQUIRED'],
    ['<main class="project-home"></main>', 'HOME'],
    ['', 'LOADING']
  ])(
    'diagnoses missing canvas without reopening, overwriting or changing the decision',
    (html, expected) => {
      document.body.innerHTML = html
      expect(probe()).toBe(expected)
    }
  )
  const denied = { passed: false, reviewId: 'review-1', subjects: [{ versionId: 'v-blue' }] }
  const saved = negativeReviewCheckpoint(projectId, 4, denied, denied)
  it('verifies the exact negative review/media version on disk and in the mounted editor', () => {
    expect(() =>
      negativeReviewCheckpoint(projectId, 4, denied, { ...denied, passed: true })
    ).toThrow('SAVE_READBACK')
    expect(() =>
      negativeReviewCheckpoint(projectId, 4, denied, { ...denied, reviewId: 'wrong' })
    ).toThrow('SAVE_READBACK')
  })
  it('rejects stale or foreign receipts even if the new process agrees with itself', () => {
    for (const mutation of [
      { graphVersion: 3 },
      { projectId: 'foreign' },
      { reviewId: 'stale' },
      { versionId: 'v-other' }
    ])
      expect(() => assertVideoReviewReopen(saved, { ...saved, ...mutation })).toThrow(
        'REOPEN_CHECKPOINT'
      )
    assertVideoReviewReopen(saved, saved)
    assertVideoReviewReopen(saved, { ...saved, graphVersion: 5 })
  })
})
