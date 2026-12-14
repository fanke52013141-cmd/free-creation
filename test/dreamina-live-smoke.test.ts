// 仅限用户明确授权后的真机验证。默认整组跳过，启用后图片与视频各付费一次；
// 绝不在失败、超时、缺号时换模型或重投，不打印签名预览、提示词或本机路径。
// DREAMINA_LIVE_SMOKE=1 只应在专门的手工测试环境中使用。
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'

describe.skipIf(process.env.DREAMINA_LIVE_SMOKE !== '1')('即梦 CLI 真实冒烟', () => {
  it('只读确认版本、账号和当前余额', async () => {
    const { probeDreamina } = await import('../src/main/gateway/dreamina-cli')
    const result = await probeDreamina()
    expect(result.version).not.toBe('unknown')
    expect(result.loggedIn).toBe(true)
    expect(result.accountFingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect(typeof result.credit).toBe('number')
  })

  it('文生图：3.0 + 1k + 1:1 取得正式图片', async () => {
    const { assertDreaminaAccount, generateImageWithDreamina } =
      await import('../src/main/gateway/dreamina-cli')
    const account = await assertDreaminaAccount()
    const result = await generateImageWithDreamina(
      {
        modelId: '3.0',
        prompt: '橘猫，城市街道，白天',
        ratio: '1:1',
        resolution: '1k',
        referencePaths: []
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      account
    )
    expect(/^data:image\/(?:jpeg|png|webp|gif);base64,/.test(result)).toBe(true)
  }, 1_200_000)

  it('文生视频：seedance2.5 + 480p + 4 秒取得正式 MP4', async () => {
    const { assertDreaminaAccount, submitDreaminaVideoWithPaths, pollVideoWithDreamina } =
      await import('../src/main/gateway/dreamina-cli')
    const account = await assertDreaminaAccount()
    const id = await submitDreaminaVideoWithPaths(
      {
        modelId: 'seedance2.5',
        mode: 'text',
        prompt: '橘猫在街道上行走，镜头跟随',
        resolution: '480p',
        ratio: '16:9',
        duration: 4
      },
      undefined,
      account
    )
    const deadline = Date.now() + 1_200_000
    const directory = await mkdtemp(join(tmpdir(), 'fc-dreamina-smoke-'))
    try {
      while (Date.now() < deadline) {
        await delay(10_000)
        const state = await pollVideoWithDreamina(id, account)
        if (state.status === 'running') continue
        expect(state.status).toBe('succeeded')
        if (!state.downloadTo) throw new Error('缺少正式视频下载方法')
        const path = join(directory, 'output.mp4')
        await state.downloadTo(path)
        expect((await stat(path)).size).toBeGreaterThan(0)
        return
      }
      throw new Error('原任务仍在等待，请在即梦端核对，不要重新提交')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }, 1_600_000)
})
