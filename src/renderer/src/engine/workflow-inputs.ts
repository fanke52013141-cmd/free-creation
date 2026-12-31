import type { WorkflowInput } from '@shared/agent-access/run-ops'
import type { CanvasEdge, CanvasNode, MediaAsset, PortDecl } from '@shared/types'
import type { ContractInputMap } from '@shared/engine/inputs'
import type { NodeValue } from '@shared/engine/values'
import { portCompatible } from '../nodes/registry'
import { portsOf } from './contracts'
import { readCompositeInstanceManifest } from '@shared/composite/outputs'

// Renderer-only draft transport. Persisted manifests, public CLI/MCP schemas and
// host receipts keep their existing representation: one ordered packet per item.
export type ScalarInput = WorkflowInput['value']
export type FormInputValue = ScalarInput | { kind: 'ordered'; values: readonly ScalarInput[] }
export type FormInput = Omit<WorkflowInput, 'value'> & { value: FormInputValue }
export const MAX_FORM_INPUT_ITEMS = 64

export function expandFormInput(port: PortDecl, input: FormInputValue): readonly ScalarInput[] {
  if (input.kind !== 'ordered') return [input]
  if (
    port.dir !== 'in' ||
    port.cardinality !== 'many' ||
    !input.values.length ||
    input.values.length > MAX_FORM_INPUT_ITEMS
  )
    throw new Error('输入契约：临时输入数量与端口不匹配')
  return input.values
}

export type RequestWorkflowInput = (request: {
  projectId: string
  title: string
  port: PortDecl
  onCancel: (listener: () => void) => () => void
}) => Promise<FormInputValue | null>

/** 汇总表单的一次缺口项（节点 + 端口）。 */
export interface WorkflowInputGap {
  nodeId: string
  title: string
  port: PortDecl
  /** Read-only wired inputs and optional per-run overrides share the same popover. */
  source?: 'connected' | 'default' | 'optional'
}

/** 批量补输入：一次列出所有缺口，返回用户填写的输入集合；null 表示取消整个运行。 */
export type RequestWorkflowInputs = (request: {
  projectId: string
  gaps: readonly WorkflowInputGap[]
  onCancel: (listener: () => void) => () => void
}) => Promise<readonly FormInput[] | null>

export interface WorkflowInputOptions {
  /** 外部 Run 任务 ID；断点台账与网关边界使用。 */
  externalTaskId?: string
  onExternalCommit?: import('@shared/agent-access/verify').RecordExternalCommit
  /** The detached run already acknowledged its own project save. */
  onBackgroundGenerationCommitted?: () => void
  /** @deprecated Use the generation-wide receipt. */
  onBackgroundImageCommitted?: () => void
  /** External task cancellation is scoped to its own run, never the global toolbar. */
  abortSignal?: AbortSignal
  inputs?: readonly FormInput[]
  requestInput?: RequestWorkflowInput
  /** GUI 优先使用的汇总表单回调；缺省时回退串行 requestInput。 */
  requestInputs?: RequestWorkflowInputs
  promptOptionalOnly?: boolean
  offerCompositeOverrides?: boolean
  confirmPaidRerun?: boolean
  /**
   * 主进程安全续跑传入的已成功步骤：其输出只从持久化结果复用，绝不再调用模型；
   * 任一已成功步骤缺少可复用输出时在启动前以 RECOVERY_INPUT_UNAVAILABLE 拒绝。
   */
  resumeCompletedNodeIds?: readonly string[]
  /**
   * 本轮汇总表单里用户「留空跳过」的可选端口。
   * 节点级预检据此不再重复询问同一个端口（D-15：可选输入重复询问）。
   */
  skippedPorts?: readonly { nodeId: string; portId: string }[]
}

/**
 * 内容即输入的节点：内容缺失时执行器必然 skipped，需把 in-text 视为待补输入。
 * 单一真值，供补输入缺口判定使用；判定条件与各执行器的 skipped 分支保持一致。
 * hasSource(portId) 表示该端口已有上游连线/已收集输入/已供临时值。
 */
export function nodeNeedsContentInput(
  nodeType: string,
  body: string,
  hasSource: (portId: string) => boolean
): boolean {
  switch (nodeType) {
    case 'text':
      return !body.trim()
    case 'ai-process':
      return !hasSource('in-json') && !hasSource('in-images')
    case 'image-gen':
      return !body.trim() && !hasSource('in-prompt')
    case 'speech':
      return !body.trim() && !hasSource('in-text')
    case 'chat': {
      if (hasSource('in-text')) return false
      // 交互式对话：已有待发送的用户消息时，消息本身即本轮输入，无需补充输入端口
      // （否则聊天发送会卡在"等待补充本次运行的输入"，无法进入生图/对话执行）。
      try {
        const data = JSON.parse(body) as {
          activeConversationId?: string
          conversations?: Array<{ id?: string; messages?: Array<{ role?: string }> }>
          messages?: Array<{ role?: string }>
        }
        const conversation =
          data.conversations?.find((item) => item.id === data.activeConversationId) ??
          data.conversations?.[0]
        const messages = conversation?.messages ?? data.messages ?? []
        if (messages.at(-1)?.role === 'user') return false
      } catch {
        /* 正文非合法 JSON 时按需要输入处理。 */
      }
      return true
    }
    case 'video':
      return !body.trim() && !hasSource('in-prompt') && !hasSource('in-text')
    case 'voice-design':
      return !body.trim() && !hasSource('in-text')
    case 'json':
    case 'storyboard':
      return !body.trim() && !hasSource('in-json') && !hasSource('in-text')
    case 'structured':
      // 正文是 JSON 模板（in-text 仅喂占位符）；正文空时需补模板，经 temporaryText 注入正文。
      return !body.trim()
    default:
      return false
  }
}

export function missingWorkflowPorts(
  node: CanvasNode,
  body: string,
  edges: readonly CanvasEdge[],
  inputs: ContractInputMap,
  supplied: readonly FormInput[],
  allowDefaultOverride = false
): PortDecl[] {
  const ports = portsOf(node).in
  const connected = new Set(
    edges.filter((edge) => edge.to.nodeId === node.id).map((edge) => edge.to.portId)
  )
  const hasInput = (id: string): boolean => (inputs.get(id)?.length ?? 0) > 0
  const isSupplied = (id: string): boolean =>
    supplied.some((entry) => entry.nodeId === node.id && entry.portId === id)
  const hasSource = (id: string): boolean => hasInput(id) || connected.has(id) || isSupplied(id)
  // 节点流公开输入的 defaultValue 与运行时必填口径一致：不强制补充临时输入。
  const fixedSatisfied = new Set<string>()
  if (node.type === 'composite') {
    const config = node.params.config
    const manifest = readCompositeInstanceManifest({
      props: { config: typeof config === 'string' ? config : undefined },
      meta: node.meta
    })
    for (const input of manifest?.inputs ?? []) {
      if (input.defaultValue !== undefined) fixedSatisfied.add(`in-${input.id}`)
    }
  }
  const needsText = nodeNeedsContentInput(node.type, body, hasSource)
  const groups = new Set<string>()
  return ports.filter((port) => {
    if (
      hasInput(port.id) ||
      connected.has(port.id) ||
      (fixedSatisfied.has(port.id) && !(allowDefaultOverride && isSupplied(port.id)))
    )
      return false
    if (port.exclusiveGroup) {
      if (
        groups.has(port.exclusiveGroup) ||
        ports.some(
          (other) =>
            other.exclusiveGroup === port.exclusiveGroup &&
            (hasInput(other.id) || connected.has(other.id))
        )
      )
        return false
      // Respect an explicitly supplied member before picking a default for the form.
      const preferred = supplied.find(
        (entry) =>
          entry.nodeId === node.id &&
          ports.some(
            (other) => other.id === entry.portId && other.exclusiveGroup === port.exclusiveGroup
          )
      )
      if (preferred && preferred.portId !== port.id) return false
      groups.add(port.exclusiveGroup)
      return true
    }
    return port.required || (port.id === 'in-text' && needsText) || isSupplied(port.id)
  })
}

// Add optional/default/wired rows to an existing GUI form. No CLI preflight
// changes, no writes to a saved definition, and no edit of wired sources.
export function compositeFormExtras(
  node: CanvasNode,
  edges: readonly CanvasEdge[],
  supplied: readonly FormInput[],
  existing: readonly Pick<WorkflowInputGap, 'nodeId' | 'port'>[],
  skipped: readonly { nodeId: string; portId: string }[] = []
): WorkflowInputGap[] {
  if (node.type !== 'composite') return []
  const config = node.params.config
  const manifest = readCompositeInstanceManifest({
    props: { config: typeof config === 'string' ? config : undefined },
    meta: node.meta
  })
  if (!manifest) return []
  const wired = new Set(edges.filter((e) => e.to.nodeId === node.id).map((e) => e.to.portId))
  const publicInputs = new Map(manifest.inputs.map((i) => ['in-' + i.id, i]))
  return portsOf(node).in.flatMap((port) => {
    if (
      existing.some((g) => g.nodeId === node.id && g.port.id === port.id) ||
      [...supplied, ...skipped].some((g) => g.nodeId === node.id && g.portId === port.id)
    )
      return []
    const pub = publicInputs.get(port.id)
    if (!pub) return []
    const source = wired.has(port.id)
      ? 'connected'
      : pub.defaultValue !== undefined
        ? 'default'
        : !port.required
          ? 'optional'
          : undefined
    return source
      ? [
          {
            nodeId: node.id,
            title: node.title || node.type,
            port: { ...port, required: false },
            source
          }
        ]
      : []
  })
}

interface WorkflowInputProps {
  text: string
  mediaId?: string
  mediaPath?: string
}

/** Same input-form rules; use the already compiled snapshot and only a node's supplied values. */
export function collectWorkflowInputGaps(
  order: readonly CanvasNode[],
  incoming: ReadonlyMap<string, readonly CanvasEdge[]>,
  supplied: readonly FormInput[],
  readProps: (nodeId: string) => WorkflowInputProps | undefined
): WorkflowInputGap[] {
  const byNode = new Map<string, FormInput[]>()
  for (const entry of supplied) {
    const values = byNode.get(entry.nodeId) ?? []
    values.push(entry)
    byNode.set(entry.nodeId, values)
  }
  const collected: ContractInputMap = new Map()
  const gaps: WorkflowInputGap[] = []
  for (const node of order) {
    const props = readProps(node.id)
    if (!props) continue
    const local = byNode.get(node.id) ?? []
    const ports = missingWorkflowPorts(
      node,
      props.text,
      incoming.get(node.id) ?? [],
      collected,
      local
    )
    if (node.type === 'image' && (!props.mediaId || !props.mediaPath)) {
      const source = portsOf(node).out.find((port) => port.id === 'out-image')
      if (source) ports.push(source)
    }
    for (const port of ports) {
      if (!local.some((entry) => entry.portId === port.id))
        gaps.push({ nodeId: node.id, title: node.title || node.type, port })
    }
  }
  return gaps
}

export function workflowInputValue(
  port: PortDecl,
  input: WorkflowInput['value'],
  assets: readonly MediaAsset[]
): NodeValue {
  if (input.kind !== 'media') {
    if (!portCompatible(input.kind, port.type)) throw new Error('输入契约：临时输入类型不匹配')
    return input
  }
  const asset = assets.find((candidate) => candidate.id === input.mediaId)
  if (!asset) throw new Error('输入契约：素材不属于当前项目或已删除')
  const kind = port.type === 'file' ? 'file' : asset.kind
  if (!portCompatible(kind, port.type)) throw new Error('输入契约：素材类型不匹配')
  return { kind, mediaId: asset.id, mediaPath: asset.path, mime: asset.mime }
}
