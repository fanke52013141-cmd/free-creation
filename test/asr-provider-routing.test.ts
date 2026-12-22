import { beforeEach, describe, expect, it, vi } from 'vitest'
import { isReadyVolcFlashAsr } from '../src/shared/volc-asr-provider'
import { resolveVolcProvider } from '../src/main/media/volc-asr-connection'
import type { ProviderSpecId } from '../src/shared/types'

const repo = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn() }))
vi.mock('../src/main/gateway/providers.repo', () => ({
  listProviders: repo.list,
  getProvider: repo.get
}))

const provider = (id: string, baseURL: string, specId: ProviderSpecId = 'volc-speech') => ({
  id, baseURL, specId, apiKey: 'test', hasApiKey: true
})
const ark = provider('a', 'https://ark.cn-beijing.volces.com/api/v3')
const legacy = provider('s', 'https://openspeech.bytedance.com')
const custom = provider('c', 'https://example.test/asr', 'doubao')

beforeEach(() => { vi.resetAllMocks() })
describe('ASR separates synthesis credentials and model connections before selecting media upload', () => {
  it('selects legacy OpenSpeech even when the first connection is Ark; UI shows the same options', async () => {
    const rows = [ark, custom, legacy]
    repo.list.mockResolvedValue(rows)
    repo.get.mockImplementation(async id => rows.find(p => p.id === id))
    expect(rows.filter(isReadyVolcFlashAsr).map(p => p.id)).toEqual(['c', 's'])
    expect((await resolveVolcProvider()).id).toBe('s')
    expect((await resolveVolcProvider('c')).id).toBe('c')
  })
  it('Ark-only is not ready, including when a previously saved ASR node explicitly selected Ark', async () => {
    repo.list.mockResolvedValue([ark])
    repo.get.mockResolvedValue(ark)
    expect(isReadyVolcFlashAsr(ark)).toBe(false)
    await expect(resolveVolcProvider()).rejects.toThrow(/OpenSpeech/)
    expect(repo.get).not.toHaveBeenCalled()
    await expect(resolveVolcProvider('a')).rejects.toThrow(/OpenSpeech/)
  })
  it('keeps default and custom ASR routes; no access key or an invalid base is not ready', () => {
    expect(isReadyVolcFlashAsr(provider('default', ''))).toBe(true)
    expect(isReadyVolcFlashAsr(custom)).toBe(true)
    expect(isReadyVolcFlashAsr({ ...legacy, hasApiKey: false })).toBe(false)
    expect(isReadyVolcFlashAsr(provider('bad', 'not a URL'))).toBe(false)
  })
})
