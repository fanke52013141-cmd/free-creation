import { z } from 'zod'
import type { ProjectFile } from '../types'

// F3 执行与结果公共契约：node.execute / run.get / run.wait / run.cancel / output.get。
// 任务事实唯一拥有者是 main 的 external_runs 账本；运行细节由权威宿主（renderer 引擎）
// 以正式报告回填。外部客户端不能伪造 running/success。

export const NODE_EXECUTE_MAX_NODES = 50
export const RUN_WAIT_MAX_TIMEOUT_MS = 120_000

export const EXTERNAL_RUN_STATES = [
  'accepted',
  'running',
  'cancel-requested',
  'completed',
  'failed',
  'cancelled'
] as const

export const CANVAS_RUN_STATES = [...EXTERNAL_RUN_STATES, 'handed-off'] as const

// A whole-canvas task is bound to the desktop run scope, not client-listed targets.
export const canvasScopeHash = z.string().regex(/^[a-f0-9]{64}$/)
const canvasScopeFields = {
  mode: z.literal('canvas'),
  graphVersion: z.number().int().nonnegative(),
  scopeHash: canvasScopeHash,
  nodeCount: z.number().int().nonnegative(),
  edgeCount: z.number().int().nonnegative()
}
export const canvasPlanDto = z.object({ projectId: z.string(), ...canvasScopeFields }).strict()
export const canvasAcceptedDto = canvasPlanDto
  .extend({
    taskId: z.string().max(160),
    accepted: z.literal(true),
    state: z.enum(CANVAS_RUN_STATES)
  })
  .strict()

const nodeRunTaskBase = z
  .object({
    taskId: z.string(),
    projectId: z.string(),
    source: z.literal('node-run'),
    state: z.enum(EXTERNAL_RUN_STATES),
    cancelRequested: z.boolean(),
    error: z.string().max(500).nullable(),
    createdAt: z.number().int().positive(),
    updatedAt: z.number().int().positive(),
    /** 任务的宿主是否仍然驻留（非打开项目上的在途任务只能视为状态未知）。 */
    hostResident: z.boolean()
  })
  .strict()

export const nodeRunTaskDto = z.discriminatedUnion('mode', [
  nodeRunTaskBase
    .extend({
      mode: z.enum(['single', 'subgraph']),
      nodeIds: z.array(z.string()).min(1).max(NODE_EXECUTE_MAX_NODES)
    })
    .strict(),
  nodeRunTaskBase
    .extend({
      ...canvasScopeFields,
      // The parent has stopped scheduling; the named node holds a separate, durable human task.
      state: z.enum(CANVAS_RUN_STATES),
      handoffNodeId: z
        .string()
        .regex(/^shape:[a-zA-Z0-9_-]{1,160}$/)
        .optional()
    })
    .strict()
])

export const outputValueDto = z
  .object({
    portId: z.string().max(100),
    kind: z.enum([
      'text',
      'markdown',
      'json',
      'media',
      'image',
      'video',
      'audio',
      'camera',
      'file',
      'any',
      'iteration'
    ]),
    /** 文本/JSON 值摘录；JSON 按 schema 校验后的原始值输出（有界）。 */
    text: z.string().max(20_000).optional(),
    json: z.unknown().optional(),
    mediaId: z.string().max(160).optional(),
    mediaPath: z.string().max(500).optional(),
    mime: z.string().max(120).optional()
  })
  .strict()

/**
 * main 侧输出投影：持久化节点 + 快照 meta → 共享确定性投影。仅覆盖已登记类型。
 *
 * 2026-11-20 规范审查（A-❌/⚠6）：本表的 outputSource 必须与 renderer 注册表
 * （specs 的 outputSource 声明）同口径——image/audio/video-asset/file 的投影
 * 读 props（mediaId/mediaPath 即真值），GUI 侧声明 document，这里此前误标 run
 * 且漏了 file。两表的一致性由 test/output-source-parity.test.ts 把守。
 * chat 有意不登记：其输出走 chat.read/chat.messages 读取，不走 output.get。
 * json 复核为 run（与 GUI 缺省一致）：「投影只读 props」只是 document 的必要条件，
 * 产品裁决（manual-run.test.ts 闸门 fixture）要求失败运行不得向下游暴露输出。
 */
export const DETERMINISTIC_OUTPUT_SOURCES: Record<string, 'document' | 'run' | 'manual-publish'> = {
  text: 'document',
  json: 'run',
  processor: 'run',
  image: 'document',
  'image-gen': 'run',
  'image-edit': 'run',
  'image-crop': 'run',
  'image-split': 'run',
  'video-frame': 'run',
  'video-clip': 'run',
  'sound-adjust': 'run',
  'silence-trim': 'run',
  'asr-subtitle': 'run',
  'video-depth': 'run',
  'video-clay': 'run',
  website: 'document',
  code: 'run',
  structured: 'run',
  storyboard: 'document',
  iterate: 'run',
  'ai-process': 'run',
  audio: 'document',
  speech: 'run',
  tts: 'run',
  video: 'run',
  'video-asset': 'document',
  timeline: 'run',
  file: 'document',
  agent: 'run',
  'ai-review': 'run',
  // C3：状态机正式 out-state 来自运行推进后的持久化实例。
  'state-machine': 'run',
  // C4：人工任务正式 out-text/out-json 来自人工提交并运行后的权威实例。
  'human-task': 'run',
  // W1：节点流实例的正式输出只来自本次固定版本运行写入的映射结果。
  composite: 'run'
}

/** Alias resolution is scoped to the same semantic node. Two competing cards have no authoritative owner. */
export function savedCard(file:ProjectFile,nodeId:string): {record: Record<string,unknown>|null;invalid:boolean} {
  const store=(file.tldrawSnapshot as {store?: Record<string,unknown>}|undefined)?.store
  if (!store || typeof store!=='object') return {record:null,invalid:false}
  const bare=nodeId.replace(/^shape:/,'')
  const keys=[bare,'shape:'+bare].filter(id=>Object.hasOwn(store,id))
  if(keys.length===0) return {record:null,invalid:false}
  if(keys.length!==1) return {record:null,invalid:true}
  const key=keys[0],record=store[key] as Record<string,unknown>|null
  const type=file.nodes.find(n=>n.id===nodeId)?.type
  const props=record?.props as Record<string,unknown>|undefined
  if(!record || record.type!=='node-card' || (record.id!=null && record.id!==key) ||
     (type && props?.nodeType!=null && props.nodeType!==type))return {record:null,invalid:true}
  return {record,invalid:false}
}
export function readSnapshotShapeMeta(file:ProjectFile,nodeId:string):Record<string,unknown>|null{
  const {record}=savedCard(file,nodeId)
  return record && record.meta && typeof record.meta==='object' ? record.meta as Record<string,unknown>:null
}
export interface ProjectionShape {
  props: Record<string, unknown>
  meta: Record<string, unknown>
}

/** 从持久化数据组装投影所需的最小 shape 视图（props 来自图数据，meta 来自快照）。 */
export function buildProjectionShape(file: ProjectFile, nodeId: string): ProjectionShape | null {
  const node = file.nodes.find((candidate) => candidate.id === nodeId)
  if (!node) return null
  const {record,invalid}=savedCard(file,nodeId)
  if(invalid)return null
  const meta = (record?.meta && typeof record.meta==='object'?record.meta:{}) as Record<string,unknown>
  const local=record?.props as Record<string,unknown>|undefined
  const config = node.params?.config
  return {
    props: {
      nodeType: node.type,
      title: node.title,
      config: typeof config === 'string' ? config : '',
      text: node.content?.kind === 'text' ? node.content.text : '',
      mediaId: node.content?.kind === 'media' ? node.content.mediaId : '',
      mediaPath: typeof node.params?.mediaPath === 'string' ? node.params.mediaPath : '',
      mediaMime: typeof node.params?.mediaMime === 'string' ? node.params.mediaMime : '',
      exec: node.exec?.status ?? 'idle',
      ...Object.fromEntries(['text','config','mediaId','mediaPath','mediaMime','exec'].flatMap(key=>
        local?.nodeType===node.type && typeof local?.[key]==='string'?[[key,local[key]]]:[]))
    },
    meta
  }
}

/** Values supplied for this run only. Media references always belong to the active project. */
export const WorkflowInputSchema = z
  .object({
    nodeId: z.string().min(1).max(180),
    portId: z.string().min(1).max(100),
    value: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('text'), text: z.string().trim().min(1).max(100000) }).strict(),
      z
        .object({ kind: z.literal('markdown'), text: z.string().trim().min(1).max(100000) })
        .strict(),
      z
        .object({
          kind: z.literal('json'),
          data: z.unknown().refine((value) => value !== undefined)
        })
        .strict(),
      z.object({ kind: z.literal('media'), mediaId: z.string().min(1).max(180) }).strict()
    ])
  })
  .strict()

export const WorkflowInputsSchema = z
  .array(WorkflowInputSchema)
  .max(64)
  .superRefine((inputs, ctx) => {
    const keys = new Set<string>()
    for (const [index, input] of inputs.entries()) {
      const key = JSON.stringify([input.nodeId, input.portId])
      if (keys.has(key)) ctx.addIssue({ code: 'custom', path: [index], message: '输入端口重复' })
      keys.add(key)
    }
  })
export type WorkflowInput = z.infer<typeof WorkflowInputSchema>
