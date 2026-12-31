import { streamText } from 'ai'
import {
  WorkspaceModelInputSchema,
  type WorkspaceModelInput
} from '../../shared/agent-flow/workspace-discussion'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { emitGatewayEvent, ensureRequestId } from '../diagnostics/gateway-events'
import type { GatewayDiagnosticsContext } from '../../shared/contracts'
import type { ScopedAgentFetchTransport } from './scoped-model-input'
import type { WireMeasurement, WorkspaceWireSend } from './workspace-wire'
type ProviderOptions = Parameters<typeof streamText>[0]['providerOptions']
function fail(code: string): never {
  throw new AgentRuntimeError(code, 'workspace-discussion')
}

export interface WorkspaceModelPort {
  measure(input: WorkspaceModelInput, signal: AbortSignal): Promise<WireMeasurement>
  send(input: WorkspaceModelInput, spec: WorkspaceWireSend, signal: AbortSignal): Promise<string>
}
/** A separate one-shot, text-only, read-only SDK channel. No tool registry, user DB, ordinary
 * chat history, decision gate, graph writes, retry, secondary recipient or model fallback. */
export class WorkspaceDiscussionModel implements WorkspaceModelPort {
  constructor(
    private readonly transport: ScopedAgentFetchTransport,
    private readonly context: GatewayDiagnosticsContext,
    private readonly providerOptions?: ProviderOptions
  ) {}
  private checked(input: WorkspaceModelInput): WorkspaceModelInput {
    const parsed = WorkspaceModelInputSchema.safeParse(input)
    if (
      !parsed.success ||
      parsed.data.projectId !== this.context.projectId ||
      parsed.data.taskId !== this.context.taskId
    )
      fail('AGENT_EFFECTIVE_INPUT_SCOPE_MISMATCH')
    if (!this.transport.workspaceWire) fail('AGENT_SCOPED_TRANSPORT_REQUIRED')
    return parsed.data
  }
  private async invoke(input: WorkspaceModelInput, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted()
    const { goal, message, inputs, workingDraft, history } = input
    const result = streamText({
      model: this.transport.model,
      providerOptions: this.providerOptions,
      maxRetries: 0,
      timeout: 30000,
      abortSignal: signal,
      maxOutputTokens: 2048,
      onError: () => {},
      experimental_telemetry: { isEnabled: false },
      system:
        '此轮只讨论本环节的试稿。本轮仅见被选择的材料与完整历史问答；不猜测缺失材料。没有执行或采用权限，不声称已执行、已批准或已发布。',
      messages: [
        {
          role: 'user',
          content: JSON.stringify({
            goal,
            inputs,
            message,
            ...(workingDraft !== undefined ? { workingDraft } : {}),
            ...(history.length ? { history } : {})
          })
        }
      ]
    })
    let reply = ''
    for await (const part of result.fullStream) {
      signal.throwIfAborted()
      if (part.type === 'error') fail('AGENT_MODEL_FAILED')
      if (part.type === 'tool-call' || part.type === 'tool-result')
        fail('AGENT_MODEL_ACTION_INVALID')
      if (part.type === 'text-delta') reply += part.text
      if (reply.length > 4096) fail('COLLABORATION_LIMIT')
    }
    if (!reply.trim()) fail('AGENT_MODEL_ACTION_INVALID')
    return reply
  }
  async measure(value: WorkspaceModelInput, signal: AbortSignal): Promise<WireMeasurement> {
    const input = this.checked(value)
    signal.throwIfAborted()
    const result = await this.transport.workspaceWire!.measure(() => this.invoke(input, signal))
    signal.throwIfAborted()
    return result
  }
  async send(
    value: WorkspaceModelInput,
    spec: WorkspaceWireSend,
    signal: AbortSignal
  ): Promise<string> {
    const input = this.checked(value),
      ctx = { ...this.context, requestId: ensureRequestId(undefined) }
    const attributes = { operation: 'agent.workspace.discuss' }
    emitGatewayEvent('model.request.started', '工作区讨论请求开始', ctx, { attributes })
    try {
      const result = await this.transport.workspaceWire!.send(spec, () =>
        this.invoke(input, signal)
      )
      signal.throwIfAborted()
      emitGatewayEvent('model.request.completed', '工作区讨论请求完成', ctx, {
        attributes,
        status: 'success'
      })
      return result
    } catch (e) {
      const code = signal.aborted
        ? 'AGENT_MODEL_CANCELLED'
        : e instanceof AgentRuntimeError
          ? e.code
          : 'AGENT_MODEL_FAILED'
      emitGatewayEvent(
        signal.aborted ? 'model.request.cancelled' : 'model.request.failed',
        '工作区讨论请求结束',
        ctx,
        {
          attributes,
          status: signal.aborted ? 'cancelled' : 'failed',
          error: new Error(code)
        }
      )
      fail(code)
    }
  }
}
