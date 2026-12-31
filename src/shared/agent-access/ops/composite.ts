import { HumanTaskValueSchema } from '../../agent-flow/node-contracts'
import { z } from 'zod'
import { CompositeSelectionInput, CompositeSelectionOutput } from '../composite-selection'
import { compositeManifestSchema, compositeTargetSchema, compositeVersionSchema } from '../../composite/manifest'

const compositeWaitingFor = z
  .object({
    internalNodeId: z.string().min(1).max(120),
    reason: z.enum(['HUMAN_INPUT_REQUIRED', 'HUMAN_INPUT_SUBMITTED']),
    revision: z.number().int().positive(),
    state: z.enum(['open', 'satisfied']),
    outputType: z.enum(['text', 'json', 'image', 'video']).optional(),
    portId: z.string().max(120).optional()
  })
  .strict()
  .optional()

export const COMPOSITE_WAIT_MAX_TIMEOUT_MS = 300_000

const capabilityId = z.string().min(1).max(80)
const semver = compositeVersionSchema
const manifest = compositeManifestSchema

/** headless 执行的公开输入值（与 WorkflowInput 值同口径；媒体按 mediaId 全局解析）。 */
const executeInputValue = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), text: z.string().min(1).max(100000) }).strict(),
  z.object({ kind: z.literal('markdown'), text: z.string().min(1).max(100000) }).strict(),
  z.object({ kind: z.literal('json'), data: z.unknown() }).strict(),
  z.object({ kind: z.literal('media'), mediaId: z.string().min(1).max(180) }).strict()
])
const executeInputs = z
  .array(z.object({ portId: z.string().min(1).max(100), value: executeInputValue }).strict())
  .max(64)

const summary = z
  .object({
    id: capabilityId,
    name: z.string().max(120),
    description: z.string().max(600),
    tags: z.array(z.string().max(40)).max(20),
    latestVersion: semver.nullable(),
    archived: z.boolean(),
    createdAt: z.number(),
    updatedAt: z.number()
  })
  .strict()

const validationIssue = z
  .object({
    // Fixed-node checks include precise, already validated graph coordinates.
    // Preserve them on the wire, without admitting any other diagnostic fields.
    nodeId: compositeTargetSchema.shape.nodeId.optional(),
    portId: compositeTargetSchema.shape.portId.optional(),
    code: z.string().max(60),
    path: z.string().max(200),
    message: z.string().max(500)
  })
  .strict()

export const COMPOSITE_OPERATIONS = {
  'composite.planFromSelection': {
    effect: 'read', idempotent: true, destructive: false, cost: 'none',
    description: '从已打开画布的选定节点生成可执行节点流候选（含未保存编辑），复用 GUI 输入规则。只读，不写原图或草稿；可通过 sources / exposePorts 调整，确认后用 draft.save / validate / publish。',
    input: CompositeSelectionInput
  },
  'composite.search': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '按名称/ID/标签搜索已发布节点流，纯草稿不在结果中；可按 limit/offset 翻页，total 是本页条数；返回固定版本摘要，不含内部图',
    input: z
      .object({
        query: z.string().max(200).optional(),
        includeArchived: z.boolean().optional(),
        limit: z.number().int().min(1).max(200).optional(),
        offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional()
      })
      .strict()
  },
  'composite.get': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '读取指定组合固定版本的 manifest（公开输入输出、依赖、执行策略）；不传版本取最新',
    input: z.object({ capabilityId, version: semver.optional() }).strict()
  },
  'composite.draft.get': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '读取组合草稿（含 revision）；不存在时返回 null',
    input: z.object({ capabilityId }).strict()
  },
  'composite.draft.save': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description:
      '创建/更新组合草稿；允许未接完的图并返回问题；expectedRevision 用于乐观并发，冲突返回 DRAFT_REVISION_CONFLICT 且保留草稿',
    input: z
      .object({ manifest, expectedRevision: z.number().int().nonnegative().optional() })
      .strict()
  },
  'composite.validate': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '按 GUI 同一规则校验组合 manifest：端口、映射、类型、基数、必填来源、DAG、依赖与预算',
    input: z.object({ manifest }).strict()
  },
  'composite.publish': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description:
      '发布不可变组合版本：同版本同摘要幂等；同版本异摘要返回 VERSION_IMMUTABLE；新版本必须递增，可带 expectedRevision 校验草稿未被他人改动',
    input: z
      .object({
        manifest,
        expectedRevision: z.number().int().nonnegative().optional()
      })
      .strict()
  },
  'composite.upgrade.preview': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '按项目内已绑定实例的实际连线预检升级：比较端口 ID/类型/Schema/必填/基数，返回阻断项及受影响节点与边',
    input: z
      .object({
        projectId: z.string().min(1).max(120),
        nodeId: z.string().min(1).max(180),
        nextManifest: manifest,
        includeInputContracts: z.boolean().optional()
      })
      .strict()
  },
  'composite.upgrade.apply': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description:
      '把画布上的节点流实例升级到指定已发布版本：先运行同一升级预检，阻断则拒绝且原实例不变；通过后以固定版本引用原子更新实例并保留兼容连线',
    input: z
      .object({
        projectId: z.string().min(1).max(120),
        nodeId: z.string().min(1).max(180),
        nextManifest: manifest,
        expectedGraphVersion: z.number().int().nonnegative()
      })
      .strict()
  },
  'composite.version.list': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '列出某个组合能力的全部已发布版本（名称/摘要/发布时间），供切换与历史查看',
    input: z.object({ capabilityId: z.string().min(1).max(120) }).strict()
  },
  'composite.run.get': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '读取一次组合运行的状态与内部步骤（固定版本、产物归属、失败原因）；部分完成标记 partial，失败的可用值仅在 partialOutputs 中供核查',
    input: z.object({ runId: z.string().min(1).max(120) }).strict()
  },
  'composite.run.list': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '列出项目最近的组合运行（状态/能力/版本/时间）',
    input: z
      .object({
        projectId: z.string().min(1).max(120),
        limit: z.number().int().min(1).max(100).optional()
      })
      .strict()
  },
  'composite.execute': {
    effect: 'execute',
    idempotent: false,
    destructive: false,
    cost: 'possible',
    description:
      '在已打开且就绪的 Free Creation 桌面工作台执行已发布节点流，不必打开原项目，未打开或未就绪则拒绝且不创建运行。inputs 按公开输入端口的完整端口 ID 喂值（portId 写 `in-<公开输入id>`，如 in-copy）；返回 runId，终态与输出经 composite.run.get / composite.execute.wait 读取。' +
      '**键约定**：outputs / outputValues 以带前缀的公开输出端口为键（out-<公开输出id>，如 out-polished），与画布连线、outputPorts 摘要、升级预检一致；resubmit 提交值同样使用 out-<id>（读取时兼容历史裸 id）。' +
      '**计费**：运行会真实执行流内模型/联网节点，必须显式 confirmCost=true 才发起（否则 COST_CONFIRM_REQUIRED，不启动任何运行）',
    input: z
      .object({
        capabilityId,
        version: semver.optional(),
        inputs: executeInputs.optional(),
        confirmCost: z.boolean().optional()
      })
      .strict()
  },
  'composite.execute.wait': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    // server 在读取请求前的默认窗口也覆盖 300s 长轮询；client 使用实际 timeoutMs+30s。
    responseTimeoutMs: COMPOSITE_WAIT_MAX_TIMEOUT_MS + 30_000,
    description:
      '阻塞等待 accepted/running 的 headless 运行变化；到达终态、waiting-input 或超时立即返回当前状态、公开输出与失败原因。waiting-input 可查看 waitingFor；人工提交通过后按运行归属继续。outputs 用 out-<id>；completed 且 partial=true 表示必填输出已交付但有分支失败，failed 的可用值只在 partialOutputs 中供核查',
    input: z
      .object({
        runId: z.string().min(1).max(120),
        timeoutMs: z.number().int().min(100).max(COMPOSITE_WAIT_MAX_TIMEOUT_MS).optional()
      })
      .strict()
  },
  'composite.run.retry': {
    effect: 'execute',
    idempotent: false,
    destructive: false,
    cost: 'possible',
    description:
      '受控重试失败的 headless 运行：仅 failed/interrupted 可重试，按原固定版本与原公开输入复跑（输入未记录则拒绝）；同一根运行重试上限 3 次；返回新 runId，终态经 composite.run.get 读取',
    input: z.object({ runId: z.string().min(1).max(120) }).strict()
  },
  // AF-07：含人工等待的节点流——提交人工结果并续跑（父子运行/外部续接）。
  'composite.run.submitHuman': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    // 人工决定：返回前等人在 GUI 点「允许提交」。
    interactive: true,
    description:
      '向等待人工的节点流运行提交某内部人工任务节点的结果（满足开放人工等待）；仅 waiting-input 且该节点有开放等待时接受；提交值经续跑消费为正式输出，不伪造自动成功；BL-01：这是人工决定，外部调用会在桌面弹出确认，只有人点允许才生效，拒绝/超时/无桌面分别返回 HUMAN_DENIED / HUMAN_DECISION_TIMEOUT / DESKTOP_UNAVAILABLE（均零副作用）',
    input: z
      .object({
        runId: z.string().min(1).max(120),
        nodeId: z.string().min(1).max(120),
        value: HumanTaskValueSchema
      })
      .strict()
  },
  'composite.run.resume': {
    effect: 'execute',
    idempotent: false,
    destructive: false,
    cost: 'possible',
    description:
      '续跑等待人工的节点流运行：消费已满足的人工提交，跳过已完成步骤（保护已付费任务），从等待节点继续；需已满足的等待；重启后的 interrupted 仅在无未核对副作用时可恢复。父 Agent Flow 控制的运行须从父流程继续。返回原 runId，终态经 composite.run.get 读取',
    input: z.object({ runId: z.string().min(1).max(120) }).strict()
  },
  'composite.run.resubmit': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    // 人工决定：外部补交正式输出前必须由人在 GUI 确认。
    interactive: true,
    description:
      '人工补交失败 headless 运行的公开输出：仅 failed/interrupted 可补交，须一次性补齐全部公开输出端口（portId 用 out-<公开输出id>，兼容历史裸 id；text/markdown/json；媒体补交暂不支持）；补交后运行 completed 但 manualSubmission=true 如实标记，不伪造自动成功；BL-01：这是人工决定，外部调用会在桌面弹出确认，只有人点允许才生效，拒绝/超时/无桌面分别返回 HUMAN_DENIED / HUMAN_DECISION_TIMEOUT / DESKTOP_UNAVAILABLE（均零副作用）',
    input: z
      .object({
        runId: z.string().min(1).max(120),
        outputs: z
          .array(
            z
              .object({
                portId: z.string().min(1).max(100),
                value: z.discriminatedUnion('kind', [
                  z
                    .object({ kind: z.literal('text'), text: z.string().min(1).max(100000) })
                    .strict(),
                  z
                    .object({ kind: z.literal('markdown'), text: z.string().min(1).max(100000) })
                    .strict(),
                  z.object({ kind: z.literal('json'), data: z.unknown() }).strict()
                ])
              })
              .strict()
          )
          .min(1)
          .max(64)
      })
      .strict()
  },
  'composite.archive': {
    effect: 'write',
    idempotent: false,
    destructive: true,
    cost: 'none',
    description: '归档/恢复组合能力；归档后默认搜索不可见，已引用版本仍可读取',
    input: z.object({ capabilityId, archived: z.boolean().optional() }).strict()
  },
  'composite.references': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '删除前引用检查：列出各项目画布上绑定该能力的实例（含固定版本）与其他节点流发布版本的嵌套依赖；归档不阻断引用',
    input: z.object({ capabilityId }).strict()
  },
  'composite.expand': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description:
      '把指定已发布固定版本的内部节点和连线复制为当前已打开画布上的独立可编辑节点。原节点流、既有实例和运行历史不变；固定媒体只复用目标项目已拥有的素材，版本或媒体无法安全解析时拒绝写入。',
    input: z
      .object({
        projectId: z.string().min(1).max(120),
        capabilityId,
        version: semver.optional(),
        expectedGraphVersion: z.number().int().nonnegative(),
        x: z.number().finite().optional(),
        y: z.number().finite().optional()
      })
      .strict()
  },
  'composite.delete': {
    effect: 'write',
    idempotent: false,
    destructive: true,
    cost: 'none',
    description:
      '默认物理删除无引用的节点流。unpack=true 时按各实例固定版本拆开全部项目中的画布实例，并归档库条目，保留运行历史和嵌套引用。',
    input: z.object({ capabilityId, unpack: z.boolean().optional() }).strict()
  }
} as const

export const COMPOSITE_OUTPUTS = {
  'composite.planFromSelection': CompositeSelectionOutput,
  'composite.search': z
    .object({
      total: z.number().int().nonnegative(),
      items: z.array(summary).max(200)
    })
    .strict(),
  'composite.get': z
    .object({
      capabilityId,
      version: semver,
      manifest,
      contentHash: z.string().regex(/^[a-f0-9]{64}$/),
      publishedAt: z.number()
    })
    .strict(),
  'composite.draft.get': z
    .object({
      capabilityId,
      manifest,
      revision: z.number().int().nonnegative(),
      updatedAt: z.number()
    })
    .strict()
    .nullable(),
  'composite.draft.save': z
    .object({ capabilityId, revision: z.number().int().positive(), updatedAt: z.number() })
    .strict(),
  'composite.validate': z
    .object({ ok: z.boolean(), issues: z.array(validationIssue).max(200) })
    .strict(),
  'composite.expand': z
    .object({
      projectId: z.string().min(1).max(120),
      capabilityId,
      version: semver,
      graphVersion: z.number().int().nonnegative(),
      saved: z.literal(true),
      created: z.array(z.object({ ref: z.string().optional(), nodeId: z.string() }).strict()).max(500),
      applied: z
        .object({
          nodeCreated: z.number().int().nonnegative(),
          nodeUpdated: z.number().int().nonnegative(),
          nodeDeleted: z.number().int().nonnegative(),
          edgeCreated: z.number().int().nonnegative(),
          edgeDeleted: z.number().int().nonnegative()
        })
        .strict(),
      media: z.array(z.object({ sourceMediaId: z.string(), mediaId: z.string() }).strict()).max(200)
    })
    .strict(),
  'composite.upgrade.preview': z
    .object({
      application: z.enum(['blocked','eligible','candidate-only']).optional(),
      previousVersion: semver,
      nextVersion: semver,
      ok: z.boolean(),
      runtimeVersion: z.number().int().positive().optional(),
      issues: z.array(validationIssue).max(200).optional(),
      impact: z
        .object({
          fromVersion: z.string().max(40),
          toVersion: z.string().max(40),
          addedInputs: z.array(z.string().max(100)).max(64),
          removedInputs: z.array(z.string().max(100)).max(64),
          addedOutputs: z.array(z.string().max(100)).max(64),
          removedOutputs: z.array(z.string().max(100)).max(64),
          typeChanged: z
            .array(
              z
                .object({
                  portId: z.string().max(100),
                  from: z.string().max(40),
                  to: z.string().max(40)
                })
                .strict()
            )
            .max(64),
          requiredChanged: z
            .array(
              z.object({ portId: z.string().max(100), from: z.boolean(), to: z.boolean() }).strict()
            )
            .max(64),
          schemaChanged: z
            .array(
              z
                .object({
                  portId: z.string().max(100),
                  from: z.string().max(120).nullable(),
                  to: z.string().max(120).nullable()
                })
                .strict()
            )
            .max(64),
          cardinalityChanged: z
            .array(
              z
                .object({
                  portId: z.string().max(100),
                  from: z.enum(['one', 'many']),
                  to: z.enum(['one', 'many'])
                })
                .strict()
            )
            .max(64),
          narrowedGroups: z.array(z.object({nodeId:z.string().max(80),portIds:z.array(z.string().max(100)).max(64)}).strict()).max(500).optional(),
          defaultChanged: z.array(z.object({portId:z.string().max(100),change:z.enum(['added','removed','changed']),callerMustProvide:z.boolean(),connections:z.array(z.object({edgeId:z.string().max(180).optional(),nodeId:z.string().max(180).optional()}).strict()).max(500)}).strict()).max(64).optional(),
          addedRequiredInputs: z.array(z.string().max(100)).max(64),
          breaking: z
            .array(
              z
                .object({
                  portId: z.string().max(100),
                  reason: z.string().max(300),
                  nodeId: z.string().max(180).optional(),
                  edgeId: z.string().max(180).optional()
                })
                .strict()
            )
            .max(64)
        })
        .strict()
        .nullable()
    })
    .strict(),
  'composite.publish': z
    .object({
      capabilityId,
      version: semver,
      contentHash: z.string().regex(/^[a-f0-9]{64}$/),
      created: z.boolean()
    })
    .strict(),
  'composite.upgrade.apply': z
    .object({
      projectId: z.string().min(1).max(120),
      nodeId: z.string().min(1).max(180),
      previousVersion: semver,
      version: semver,
      graphVersion: z.number().int().nonnegative()
    })
    .strict(),
  'composite.version.list': z.array(z.unknown()),
  'composite.run.get': z
    .object({ run: z.unknown(), steps: z.array(z.unknown()), waitingFor: compositeWaitingFor })
    .strict()
    .nullable(),
  'composite.run.list': z.array(z.unknown()),
  'composite.execute': z
    .object({
      runId: z.string().min(1).max(120),
      capabilityId,
      version: semver,
      status: z.literal('running')
    })
    .strict(),
  'composite.execute.wait': z
    .object({
      runId: z.string().min(1).max(120),
      // 与 CompositeRunStatus 完整对齐；waiting-input 是可见暂停，不是响应校验错误。
      status: z.enum([
        'accepted',
        'running',
        'waiting-input',
        'completed',
        'failed',
        'cancelled',
        'interrupted',
        'unknown'
      ]),
      outputs: z.record(z.string(), z.unknown()).optional(),
      /** Only completed required outputs are formal; partial is a branch warning. */
      partial: z.literal(true).optional(),
      /** Failed run: inspection only, never an implicit downstream delivery. */
      partialOutputs: z.record(z.string(), z.unknown()).optional(),
      reason: z.string().optional(),
      waitingFor: compositeWaitingFor,
      failure: z
        .object({
          code: z.string(),
          phase: z.string(),
          nodeId: z.string().optional(),
          portId: z.string().optional(),
          publicPortId: z.string().max(120).optional()
        })
        .strict()
        .optional(),
      /** W4：人工补交完成的运行如实标记（不伪造自动成功）。 */
      manualSubmission: z.boolean().optional(),
      /** W4：重试链根运行 ID（非重试运行缺省）。 */
      retryOf: z.string().max(120).optional()
    })
    .strict(),
  'composite.run.retry': z
    .object({
      runId: z.string().min(1).max(120),
      retryOf: z.string().min(1).max(120),
      capabilityId,
      version: semver,
      status: z.literal('running'),
      retriesUsed: z.number().int().min(1).max(3)
    })
    .strict(),
  'composite.run.resubmit': z
    .object({
      runId: z.string().min(1).max(120),
      status: z.literal('completed'),
      manualSubmission: z.literal(true),
      outputPorts: z.array(z.string().max(100)).max(64)
    })
    .strict(),
  'composite.run.submitHuman': z
    .object({
      runId: z.string().min(1).max(120),
      nodeId: z.string().min(1).max(120),
      satisfied: z.boolean()
    })
    .strict(),
  'composite.run.resume': z
    .object({
      runId: z.string().min(1).max(120),
      capabilityId,
      version: semver,
      status: z.literal('running')
    })
    .strict(),
  'composite.archive': z.object({ capabilityId, archived: z.boolean() }).strict(),
  'composite.references': z
    .object({
      capabilityId,
      projectInstances: z
        .array(
          z
            .object({
              projectId: z.string().max(120),
              projectName: z.string().max(200),
              nodeId: z.string().max(180),
              version: z.string().max(40)
            })
            .strict()
        )
        .max(2000),
      nestedVersions: z
        .array(
          z
            .object({
              capabilityId,
              version: semver,
              refVersion: z.string().max(40)
            })
            .strict()
        )
        .max(2000)
    })
    .strict(),
  'composite.delete': z.object({ capabilityId, deleted: z.boolean() }).strict()
} as const

export const COMPOSITE_OPERATION_IDS = Object.keys(COMPOSITE_OPERATIONS) as Array<
  keyof typeof COMPOSITE_OPERATIONS
>
