import type { Editor } from 'tldraw'
import type { DesktopRequest } from '@shared/agent-access/desktop'
import type { CompositeRunOutcome } from '@shared/engine/composite-run-contract'
import type { NodeValuePacket } from '@shared/engine/inputs'
import type { NodeValue } from '@shared/engine/values'
import { useGatewayStore } from '../stores/gateway'
import { runCompositeIsolated } from './run-composite'

/**
 * headless 节点流执行受理（脱离项目/画布）：台账认领后回执释放 desktop 写入槽，
 * 隔离 editor 异步运行，终态与输出经运行台账（composite.run.get）回填。
 * 与画布执行共用 runCompositeIsolated，输出契约一致。
 */
export async function handleHeadlessCompositeExecute(
  request: DesktopRequest
): Promise<CompositeRunOutcome | undefined> {
  let replied = false
  const reply = (ok: boolean, errorCode?: string): void => {
    if (replied) return
    replied = true
    window.api.replyLocalAgentDesktop({
      requestId: request.requestId,
      projectId: request.projectId,
      ok,
      graphVersion: 0,
      ...(ok ? {} : { validated: true, ...(errorCode ? { errorCode } : {}) })
    })
  }
  try {
    if (Date.now() >= request.expiresAt) throw new Error('REQUEST_EXPIRED')
    const manifest = request.compositeManifest
    if (!manifest) throw new Error('MANIFEST_MISSING')
    await useGatewayStore.getState().load()
    const providers = useGatewayStore.getState().providers
    if (Date.now() >= request.expiresAt) throw new Error('REQUEST_EXPIRED')
    const runId = request.ownRunId
    if (!runId || (request.compositeResumeRunId && request.compositeResumeRunId !== runId))
      throw new Error('COMPOSITE_RUN_ID_REQUIRED')
    const inputs = new Map<string, NodeValuePacket[]>()
    for (const entry of request.compositeInputs ?? []) {
      const value = entry.value as NodeValue
      const packet: NodeValuePacket = {
        type: value.kind,
        value,
        source: { nodeId: 'headless-input', portId: entry.portId, runId },
        createdAt: Date.now()
      }
      const list = inputs.get(entry.portId) ?? []
      list.push(packet)
      inputs.set(entry.portId, list)
    }
    const result = await runCompositeIsolated(
      null as unknown as Editor,
      request.projectId,
      providers,
      {
        manifest,
        inputs,
        ownRunId: runId,
        onAdmitted: () => {
          if (Date.now() >= request.expiresAt) throw new Error('REQUEST_EXPIRED')
          reply(true)
        },
        headless: true,
        // W4 受控重试：公开输入值/重试链随运行创建原子落盘。
        inputValues: request.compositeInputValues,
        retryOf: request.compositeRetryOf,
        // AF-07：人工等待续跑——复用 runId、消费已满足提交、跳过已完成步骤。
        resumeRunId: request.compositeResumeRunId,
        resumeWaitRevision: request.compositeResumeWaitRevision,
        humanSubmissions: request.compositeHumanSubmissions as
          Record<string, import('@shared/agent-flow/node-contracts').HumanTaskValue> | undefined,
        completedSteps: request.compositeCompletedSteps,
        stepOutputs: request.compositeStepOutputs as
          | Record<
              string,
              {
                nodeResult: string | null
                nodeExtra?: string
                humanTask?: string
                nodeRun: unknown
              }
            >
          | undefined
      }
    )
    if (!replied) reply(false, 'COMPOSITE_START_UNCONFIRMED')
    return result
  } catch (error) {
    reply(false, error instanceof Error ? error.message.slice(0, 80) : 'HEADLESS_EXECUTE_FAILED')
    return undefined
  }
}
