import { afterEach, describe, expect, it, vi } from 'vitest'
import { verifyFixedAudioPreview } from './harness/agent-flow/fixed-audio-preview'

const metadata = {
  hasInlinePlayer: true,
  hasPreviewPlayer: true,
  controls: true,
  sameSource: true,
  readyState: 1,
  mediaError: 0,
  positiveDuration: true,
  matchingDuration: true
}

afterEach(() => {
  vi.useRealTimers()
})

describe('reopened fixed audio modal acceptance', () => {
  it('waits for actual metadata and does not start playback or request a device', async () => {
    vi.useFakeTimers()
    const executeJavaScript = vi.fn()
      .mockResolvedValueOnce({
        ...metadata, readyState: 0, positiveDuration: false, matchingDuration: false
      })
      .mockResolvedValueOnce(metadata)
    const preview = verifyFixedAudioPreview({ executeJavaScript }, 'shape:fixture-audio')
    const outcome = expect(preview).resolves.toBeUndefined()
    await vi.runAllTimersAsync()
    await outcome
    const probe = executeJavaScript.mock.calls[0][0]
    expect(probe).toContain('shape:fixture-audio')
    expect(probe).toContain('audio[data-node-pointer="control"]')
    expect(probe).toContain('.media-preview-audio .media-preview-stage audio')
    expect(probe).not.toMatch(/\.play\(|setSinkId|\.click\(|dispatchEvent/)
    expect(executeJavaScript).toHaveBeenCalledTimes(2)
  })

  it.each([
    [{ hasInlinePlayer: false }, 'AUDIO_FIXED_INLINE_PLAYER_MISSING'],
    [{ hasPreviewPlayer: false }, 'AUDIO_FIXED_PREVIEW_PLAYER_MISSING'],
    [{ controls: false }, 'AUDIO_FIXED_PREVIEW_CONTROLS_MISSING'],
    [{ sameSource: false }, 'AUDIO_FIXED_PREVIEW_SOURCE_MISMATCH'],
    [{ mediaError: 4 }, 'AUDIO_FIXED_PREVIEW_DECODE_FAILED'],
    [{ positiveDuration: false }, 'AUDIO_FIXED_PREVIEW_DURATION_INVALID'],
    [{ matchingDuration: false }, 'AUDIO_FIXED_PREVIEW_DURATION_MISMATCH']
  ])('does not accept an incomplete or unrelated preview: %s', async (patch, reason) => {
    const executeJavaScript = vi.fn().mockResolvedValue({ ...metadata, ...patch })
    await expect(verifyFixedAudioPreview({ executeJavaScript }, 'shape:audio')).rejects.toThrow(reason)
  })

  it('fails if an empty or hung decoder never provides metadata', async () => {
    vi.useFakeTimers()
    const executeJavaScript = vi.fn().mockResolvedValue({ ...metadata, readyState: 0 })
    const preview = verifyFixedAudioPreview({ executeJavaScript }, 'shape:audio')
    const outcome = expect(preview).rejects.toThrow('AUDIO_FIXED_PREVIEW_METADATA_TIMEOUT')
    await vi.runAllTimersAsync()
    await outcome
    expect(executeJavaScript).toHaveBeenCalledTimes(100)
  })
})
