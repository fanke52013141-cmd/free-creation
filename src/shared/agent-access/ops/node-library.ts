import { z } from 'zod'
import { identifier, nodeId, revision, templateSummary } from './common'

/**
 * 节点库（F7）：全类型单节点与组合保存/命名/更新/删除/搜索/实例化。
 *
 * 新增操作的方法：在本文件的 `NODE_LIBRARY_OPERATIONS` 里登记
 * { effect, description, input }，并在 `NODE_LIBRARY_OUTPUTS` 里给出输出 Schema
 * （registry.ts 用 satisfies Record<AccessOperationId, z.ZodType> 强制成对）。
 * 之后必须在 src/main/agent-access/service.ts 的 dispatch 中给出实现，
 * 否则 TypeScript 的 unhandledOperation(never) 会直接失败——这是有意的：
 * 登记但无实现的幽灵操作不能存在。共享字段请从 ./common 引入。
 *
 * 兼容边界：既有 `node.library.save`（AI 对话技能预设子集，只接收单个 chat 节点）
 * 保持原样不动；通用组合保存是新增的 `node.library.compose`。官方节点流的本机
 * 覆盖与个人条目同由主进程仓库投影，GUI 节点库面板和外部入口读取同一有效条目。
 */

/** 单个组合条目的节点/连线上限；insert 会展开成同一批 graph.patch 操作。 */
export const NODE_LIBRARY_MAX_NODES = 40
export const NODE_LIBRARY_MAX_EDGES = 120

export const librarySourceFilter = z.enum(['all', 'personal', 'official']).default('all')
export const libraryOriginFields = {
  source: z.enum(['personal', 'official']),
  /** Official IDs include their published template revision. Editable personal entries have no such revision. */
  templateVersion: z.number().int().positive().optional()
}
const entryId = identifier
/** 节点库条目里的节点类型名（含历史类型，不做 Active 白名单裁剪）。 */
const libraryNodeType = z.string().min(1).max(60)
const edgeRef = z.number().int().min(0).max(NODE_LIBRARY_MAX_NODES - 1)

const insertCoord = z.number().finite().min(-100000).max(100000)

export const NODE_LIBRARY_OPERATIONS = {
  'node.library.compose': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description:
      '把项目中选中的多个节点及它们之间的连线保存为节点库组合条目（含媒体引用记录）；排除聊天历史、附件与运行结果',
    input: revision
      .extend({
        name: z.string().trim().min(1).max(120),
        nodeIds: z.array(nodeId).min(1).max(NODE_LIBRARY_MAX_NODES)
      })
      .strict()
  },
  'node.library.update': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description: '重命名个人或当前版本官方节点流条目；官方编辑只保存在本机，画布不受影响',
    input: z.object({ entryId, name: z.string().trim().min(1).max(120) }).strict()
  },
  'node.library.replace': {
    effect: 'write',
    idempotent: false,
    destructive: true,
    cost: 'none',
    description:
      '用当前项目画布上选中的节点及其连线原位覆盖节点库条目的内容（同 GUI「编辑节点」保存路径）；官方编辑只覆盖本机当前模板版本，条目名称与画布不受影响，媒体引用随内容重新记录',
    input: revision
      .extend({
        entryId,
        nodeIds: z.array(nodeId).min(1).max(NODE_LIBRARY_MAX_NODES)
      })
      .strict()
  },
  'node.library.delete': {
    effect: 'delete',
    idempotent: false,
    destructive: true,
    cost: 'none',
    description: '删除个人节点库条目或在本机隐藏当前版本官方节点流；已插入的副本不受影响',
    input: z.object({ entryId }).strict()
  },
  'node.library.duplicate': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description: '把个人或官方节点流复制为可编辑的个人条目；不修改来源条目或画布',
    input: z.object({ entryId, name: z.string().trim().min(1).max(120).optional() }).strict()
  },
  'node.library.get': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '读取节点库条目详情（节点类型/标题/尺寸/正文与配置存在性/媒体引用/连线拓扑）；不返回配置与正文内容',
    input: z.object({ entryId }).strict()
  },
  'node.library.search': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description: '搜索官方或个人节点模板（默认全部），按名称、节点标题和类型过滤后分页；个人模板还可检索正文，插入不执行',
    input: z
      .object({
        source: librarySourceFilter,
        query: z.string().max(200).optional(),
        nodeType: libraryNodeType.optional(),
        offset: z.number().int().min(0).max(100000).default(0),
        limit: z.number().int().min(1).max(100).default(50)
      })
      .strict()
  },
  'node.library.insert': {
    effect: 'write',
    idempotent: false,
    destructive: false,
    cost: 'none',
    description:
      '先 project.open 打开目标画布，再插入个人模板或固定版本官方模板。复制节点、连线与受控媒体引用并保存，不自动执行或发布。',
    input: revision
      .extend({
        entryId,
        /** 落点左上角；节点相对偏移沿用条目保存时的组合布局。缺省 (0,0)。 */
        x: insertCoord.optional(),
        y: insertCoord.optional()
      })
      .strict()
  }
} as const

const libraryImpact = z
  .object({
    nodeCount: z.number().int().nonnegative(),
    edgeCount: z.number().int().nonnegative(),
    groupCount: z.number().int().nonnegative()
  })
  .strict()

const mediaOutcome = z
  .object({
    /** 条目里记录的源媒体 ID（只出现在回执与条目内部，不进入节点 op）。 */
    entryMediaId: z.string().max(40),
    /** 目标项目里新登记的媒体 ID（跨画布不串用：每个项目各自的受控媒体）。 */
    mediaId: z.string().max(40)
  })
  .strict()

export const NODE_LIBRARY_OUTPUTS = {
  'node.library.compose': templateSummary,
  'node.library.update': templateSummary,
  'node.library.replace': templateSummary,
  'node.library.delete': z
    .object({ entryId, deleted: z.literal(true) })
    .strict(),
  'node.library.duplicate': templateSummary,
  'node.library.get': z
    .object({
      entryId,
      name: z.string().max(200),
      createdAt: z.number(),
      nodeCount: z.number().int().nonnegative(),
      ...libraryOriginFields,
      impact: libraryImpact,
      nodes: z
        .array(
          z
            .object({
              nodeType: libraryNodeType,
              title: z.string().max(200),
              dx: z.number(),
              dy: z.number(),
              w: z.number(),
              h: z.number(),
              hasText: z.boolean(),
              configBytes: z.number().int().nonnegative(),
              mediaId: z.string().max(40).optional(),
              mediaRefCount: z.number().int().nonnegative()
            })
            .strict()
        )
        .max(NODE_LIBRARY_MAX_NODES),
      edges: z
        .array(
          z
            .object({
              fromIdx: edgeRef,
              toIdx: edgeRef,
              fromPort: z.string().max(100).optional(),
              toPort: z.string().max(100).optional(),
              connectOrder: z.number().int().min(1).max(999).optional()
            })
            .strict()
        )
        .max(NODE_LIBRARY_MAX_EDGES)
    })
    .strict(),
  'node.library.search': z
    .object({
      total: z.number().int().nonnegative(),
      items: z
        .array(
          z
            .object({
              id: identifier,
              name: z.string().max(200),
              createdAt: z.number(),
              nodeCount: z.number().int().nonnegative(),
              ...libraryOriginFields,
              nodeTypes: z.array(libraryNodeType).max(NODE_LIBRARY_MAX_NODES)
            })
            .strict()
        )
        .max(100)
    })
    .strict(),
  'node.library.insert': z
    .object({
      projectId: identifier,
      graphVersion: z.number().int().nonnegative(),
      saved: z.literal(true),
      entryId,
      /** 宿主创建的节点与连线 ID（ref 对应本次提交的临时引用）。 */
      created: z
        .array(
          z
            .object({ ref: z.string().max(64).optional(), nodeId: z.string().max(180) })
            .strict()
        )
        .max(200),
      applied: z
        .object({
          nodeCreated: z.number().int().nonnegative(),
          nodeUpdated: z.number().int().nonnegative(),
          nodeDeleted: z.number().int().nonnegative(),
          edgeCreated: z.number().int().nonnegative(),
          edgeDeleted: z.number().int().nonnegative()
        })
        .strict(),
      /** 复制进目标项目的媒体（无媒体引用时为空数组）。 */
      media: z.array(mediaOutcome).max(64),
      /** 条目里端口不确定而未恢复的旧连线数（与 GUI 插入同一跳过规则）。 */
      skippedEdges: z.number().int().nonnegative()
    })
    .strict()
} as const
