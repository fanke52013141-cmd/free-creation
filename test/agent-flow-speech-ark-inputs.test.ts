import { describe, expect, it } from 'vitest'
import { speechFlowInputsValid } from '@shared/agent-flow/video-adapter'
import { ARK_AUDIO_MODEL } from '@shared/speech'

const refs = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    kind: 'audio' as const,
    mediaId: 'a' + i,
    mediaPath: 'projects/p/media/' + i + '.wav',
    mime: 'audio/wav',
    contentSha256: 'a'.repeat(64)
  }))
const check = (modelId: string, n: number, voiceId = '') =>
  speechFlowInputsValid({ backend: 'volc', modelId, voiceId }, [
    { targetPortId: 'in-audio', values: refs(n) }
  ])

describe('immutable speech references in Agent Flow admission and command validation', () => {
  it.each([
    [4, '', true], [6, '', true], [7, '', false],
    [5, 'speaker_1', true], [6, 'speaker_1', false], [6, ' ', true]
  ] as const)('Ark: %i clips, speaker %j, admitted=%j', (n, speaker, expected) => {
    expect(check(ARK_AUDIO_MODEL, n, speaker)).toBe(expected)
  })

  it.each(['seed-audio-1.0', ''])('keeps the previous 3-reference ceiling for model %j', (id) => {
    expect(check(id, 3)).toBe(true)
    expect(check(id, 4)).toBe(false)
  })

  it('still rejects missing content hashes and uploaded mutable config references', () => {
    const config = { backend: 'volc', modelId: ARK_AUDIO_MODEL }
    const values = refs(4)
    values[1].contentSha256 = ''
    expect(speechFlowInputsValid(config, [{ targetPortId: 'in-audio', values }])).toBe(false)
    expect(speechFlowInputsValid({ ...config, referenceAudioId: 'mutable' }, [])).toBe(false)
  })
})
