import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import type { ZodType } from 'zod'
import type { ProjectFile } from '../../shared/types'
import { AgentNodeConfigSchema } from '../../shared/agent-flow/node-contracts'
import {
  FlowDefinitionSchema,
  definitionContent,
  diffDefinitions,
  type FlowDefinition,
  type DefinitionDiff,
  FlowGraphDefinitionSchema,
  graphDefinitionContent,
  diffGraphDefinitions,
  type FlowGraphDefinition,
  type GraphDefinitionDiff
} from '../../shared/agent-flow/flow-definition'
import {
  FlowGraphSchema,
  validateFlowGraph,
  type FlowGraph
} from '../../shared/agent-flow/flow-graph'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { buildCapabilityCatalog } from '../../shared/agent-flow/capability-catalog'
import { listAllCompositeVersions } from '../store/composite.repo'
import { assertProfessionalGraphSkills } from './professional-skills'
import { FlowSkillStore } from './skill-store'

const sha256 = (value: string): string =>
  `sha256:${createHash('sha256').update(value).digest('hex')}`

const INTEGRITY_MISMATCH = 'FLOW_DEFINITION_INTEGRITY_MISMATCH'
const SCHEMA_UNSUPPORTED = 'FLOW_DEFINITION_SCHEMA_UNSUPPORTED'
type DefinitionKind = 'fixed-order' | 'graph'
type Definition = FlowDefinition | FlowGraphDefinition

interface DefinitionRow {
  definition_id: string
  version: number
  body_json: string
  content_hash: string
  created_at: number
}

interface VerifiedDefinition {
  kind: DefinitionKind
  body: Record<string, unknown>
}

/** The original v1 publishers hash the persisted content fields, not later parser defaults. */
function verifyDefinitionRow(row: DefinitionRow): VerifiedDefinition {
  try {
    const body: unknown = JSON.parse(row.body_json)
    if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
      const record = body as Record<string, unknown>
      const hasGraph = Object.hasOwn(record, 'graph')
      const hasFixed = Object.hasOwn(record, 'coordinatorGoal') && Object.hasOwn(record, 'stages')
      const hasAnyFixed =
        Object.hasOwn(record, 'coordinatorGoal') || Object.hasOwn(record, 'stages')
      const kind = hasGraph && !hasAnyFixed ? 'graph' : hasFixed && !hasGraph ? 'fixed-order' : null
      if (
        kind &&
        record.definitionId === row.definition_id &&
        record.version === row.version &&
        record.createdAt === row.created_at &&
        record.contentHash === row.content_hash
      ) {
        const content =
          kind === 'graph'
            ? { name: record.name, graph: record.graph }
            : { name: record.name, coordinatorGoal: record.coordinatorGoal, stages: record.stages }
        if (sha256(canonicalFlowJson(content)) === row.content_hash) return { kind, body: record }
      }
    }
  } catch {
    // Malformed JSON or non-canonical data is not a missing version.
  }
  throw new AgentRuntimeError(INTEGRITY_MISMATCH, 'definition')
}

function decodeDefinition<T extends Definition>(schema: ZodType<T>, row: VerifiedDefinition): T {
  const parsed = schema.safeParse(row.body)
  if (!parsed.success) throw new AgentRuntimeError(SCHEMA_UNSUPPORTED, 'definition')
  return parsed.data
}

/**
 * AF-06 immutable flow snapshots. The two kinds share a historical table and a single version
 * sequence per ID. Legacy mixed IDs remain readable but cannot be extended. No old row is rewritten.
 */
export class FlowDefinitionStore {
  constructor(
    private readonly db: Database.Database,
    private readonly open: (id: string) => ProjectFile | null,
    private readonly catalog: () => ReturnType<typeof buildCapabilityCatalog> = () =>
      buildCapabilityCatalog(listAllCompositeVersions())
  ) {}

  private rows(projectId: string, definitionId?: string): Iterable<DefinitionRow> {
    const columns = 'definition_id, version, body_json, content_hash, created_at'
    return (
      definitionId === undefined
        ? this.db
            .prepare(
              `SELECT ${columns} FROM flow_definitions WHERE project_id=? ORDER BY definition_id, version DESC`
            )
            .iterate(projectId)
        : this.db
            .prepare(
              `SELECT ${columns} FROM flow_definitions WHERE project_id=? AND definition_id=? ORDER BY version DESC`
            )
            .iterate(projectId, definitionId)
    ) as Iterable<DefinitionRow>
  }

  private selectVersion<T extends Definition>(
    projectId: string,
    definitionId: string,
    version: number | undefined,
    kind: DefinitionKind,
    schema: ZodType<T>
  ): T | null {
    if (version !== undefined) {
      const row = this.db
        .prepare(
          'SELECT * FROM flow_definitions WHERE project_id=? AND definition_id=? AND version=?'
        )
        .get(projectId, definitionId, version) as DefinitionRow | undefined
      if (!row) return null
      const verified = verifyDefinitionRow(row)
      return verified.kind === kind ? decodeDefinition(schema, verified) : null
    }
    // Do not fall back on corruption; a broken row's original kind cannot be trusted.
    for (const row of this.rows(projectId, definitionId)) {
      const verified = verifyDefinitionRow(row)
      if (verified.kind === kind) return decodeDefinition(schema, verified)
    }
    return null
  }

  private listVersions<T extends Definition>(
    projectId: string,
    kind: DefinitionKind,
    schema: ZodType<T>
  ): T[] {
    const chosen = new Set<string>()
    const list: T[] = []
    for (const row of this.rows(projectId)) {
      if (chosen.has(row.definition_id)) continue
      try {
        const verified = verifyDefinitionRow(row)
        if (verified.kind !== kind) continue
        chosen.add(row.definition_id)
        list.push(decodeDefinition(schema, verified))
      } catch (error) {
        if (
          !(error instanceof AgentRuntimeError) ||
          (error.code !== INTEGRITY_MISMATCH && error.code !== SCHEMA_UNSUPPORTED)
        )
          throw error
        // Keep other definitions visible, but never silently advertise a prior version of this ID.
        chosen.add(row.definition_id)
      }
    }
    return list
  }

  private append<T extends Definition>(
    projectId: string,
    definitionId: string,
    kind: DefinitionKind,
    create: (version: number) => T
  ): T {
    return this.db
      .transaction(() => {
        let lastVersion = 0
        for (const row of this.rows(projectId, definitionId)) {
          const verified = verifyDefinitionRow(row)
          if (verified.kind !== kind)
            throw new AgentRuntimeError('FLOW_DEFINITION_KIND_CONFLICT', 'definition')
          lastVersion = Math.max(lastVersion, row.version)
        }
        const definition = create(lastVersion + 1)
        this.db
          .prepare(
            `INSERT INTO flow_definitions
          (project_id, definition_id, version, body_json, content_hash, created_at) VALUES (?,?,?,?,?,?)`
          )
          .run(
            projectId,
            definitionId,
            definition.version,
            JSON.stringify(definition),
            definition.contentHash,
            definition.createdAt
          )
        return definition
      })
      .immediate()
  }

  /** 从主控节点已保存配置发布一个新定义版本（版本递增；内容相同也允许新版本以便评测）。 */
  publish(input: {
    projectId: string
    definitionId: string
    name: string
    coordinatorNodeId: string
    expectedContentHash?: string
  }): FlowDefinition {
    const file = this.open(input.projectId)
    if (!file) throw new AgentRuntimeError('FLOW_PROJECT_INACTIVE', 'definition')
    const shape = (
      file.tldrawSnapshot as {
        store: Record<string, { props: { nodeType: string; config: string; text: string } }>
      }
    ).store[input.coordinatorNodeId]
    if (!shape || shape.props.nodeType !== 'agent')
      throw new AgentRuntimeError('FLOW_DEFINITION_NODE_INVALID', 'definition')
    const config = AgentNodeConfigSchema.parse(JSON.parse(shape.props.config))
    if (config.executionMode !== 'fixed-order' || !config.stages)
      throw new AgentRuntimeError('FLOW_DEFINITION_NOT_FIXED_ORDER', 'definition')
    const content = definitionContent({
      name: input.name,
      coordinatorGoal: shape.props.text,
      stages: config.stages
    })
    const contentHash = sha256(canonicalFlowJson(content))
    if (input.expectedContentHash !== undefined && input.expectedContentHash !== contentHash)
      throw new AgentRuntimeError('FLOW_DEFINITION_DRAFT_CHANGED', 'definition')
    return this.append(input.projectId, input.definitionId, 'fixed-order', (version) =>
      FlowDefinitionSchema.parse({
        schemaVersion: 1,
        definitionId: input.definitionId,
        version,
        ...content,
        contentHash,
        createdAt: Date.now()
      })
    )
  }

  get(projectId: string, definitionId: string, version?: number): FlowDefinition | null {
    return this.selectVersion(projectId, definitionId, version, 'fixed-order', FlowDefinitionSchema)
  }

  list(projectId: string): FlowDefinition[] {
    return this.listVersions(projectId, 'fixed-order', FlowDefinitionSchema)
  }

  diff(
    projectId: string,
    definitionId: string,
    versionA: number,
    versionB: number
  ): DefinitionDiff {
    const a = this.get(projectId, definitionId, versionA)
    const b = this.get(projectId, definitionId, versionB)
    if (!a || !b) throw new AgentRuntimeError('FLOW_DEFINITION_MISSING', 'definition')
    return diffDefinitions(definitionContent(a), definitionContent(b))
  }

  /** ④P6：发布一个 FlowGraph 定义版本（校验图→contentHash→版本递增；不可变）。 */
  publishGraph(input: {
    projectId: string
    definitionId: string
    name: string
    graph: FlowGraph
  }): FlowGraphDefinition {
    if (!this.open(input.projectId))
      throw new AgentRuntimeError('FLOW_PROJECT_INACTIVE', 'definition')
    const graph = FlowGraphSchema.parse(input.graph)
    const validation = validateFlowGraph(graph, { catalog: this.catalog() })
    if (!validation.ok)
      throw new AgentRuntimeError(validation.errors[0]?.code ?? 'FLOW_GRAPH_INVALID', 'definition')
    assertProfessionalGraphSkills(new FlowSkillStore(this.db), graph)
    const content = graphDefinitionContent({ name: input.name, graph })
    return this.append(input.projectId, input.definitionId, 'graph', (version) =>
      FlowGraphDefinitionSchema.parse({
        schemaVersion: 1,
        definitionId: input.definitionId,
        version,
        ...content,
        contentHash: sha256(canonicalFlowJson(content)),
        createdAt: Date.now()
      })
    )
  }

  getGraph(projectId: string, definitionId: string, version?: number): FlowGraphDefinition | null {
    return this.selectVersion(projectId, definitionId, version, 'graph', FlowGraphDefinitionSchema)
  }

  listGraph(projectId: string): FlowGraphDefinition[] {
    return this.listVersions(projectId, 'graph', FlowGraphDefinitionSchema)
  }

  diffGraph(
    projectId: string,
    definitionId: string,
    versionA: number,
    versionB: number
  ): GraphDefinitionDiff {
    const a = this.getGraph(projectId, definitionId, versionA)
    const b = this.getGraph(projectId, definitionId, versionB)
    if (!a || !b) throw new AgentRuntimeError('FLOW_DEFINITION_MISSING', 'definition')
    return diffGraphDefinitions(graphDefinitionContent(a), graphDefinitionContent(b))
  }
}
