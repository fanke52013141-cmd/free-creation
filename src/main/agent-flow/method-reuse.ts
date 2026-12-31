import {isStageWorkspaceEnabled} from './stage-workspace-host'
import type Database from 'better-sqlite3'
import type { ProjectFile } from '../../shared/types'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { AgentNodeConfigSchema } from '../../shared/agent-flow/node-contracts'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { FlowGraphSchema } from '../../shared/agent-flow/flow-graph'
import type { FlowGraphPreview } from '../../shared/agent-flow/flow-graph-compiler'
import { FlowDefinitionStore } from './definition-store'
import { graphCanvasVersion } from './graph-canvas-version'

import { MethodSelectionSchema } from '../../shared/agent-flow/method-contracts'
export { MethodStartSchema, MethodSelectionSchema, type MethodSelection } from '../../shared/agent-flow/method-contracts'
export interface ReusableMethodBinding {
  projectId: string
  coordinatorNodeId: string
  buildId: string
  graphVersion: number
}
const fail = (code: string): never => {
  throw new AgentRuntimeError(code, 'definition')
}

/** Only the real saved and committed canvas may be reused; never compile a
 * second graph for repeat execution. An immutable version is not an approval.
 * Caller must recheck while holding the project write lock at actual admission. */
export function selectReusableMethod(
  db: Database.Database,
  file: ProjectFile,
  raw: unknown
): ReusableMethodBinding {
  if(!isStageWorkspaceEnabled(db,file.meta.id))return fail('WORKSPACE_DISABLED')
  const q = MethodSelectionSchema.parse(raw)
  const def = new FlowDefinitionStore(db, (id) => (id === file.meta.id ? file : null)).getGraph(
    file.meta.id,
    q.definitionId,
    q.version
  )
  if (!def || def.contentHash !== q.contentHash) return fail('FLOW_DEFINITION_MISSING')
  const shapes =
    (
      file.tldrawSnapshot as
        | {
            store?: Record<
              string,
              { meta?: Record<string, unknown>; props?: { nodeType?: string; config?: string } }
            >
          }
        | undefined
    )?.store ?? {}
  const matches: ReusableMethodBinding[] = []
  let diverged = false
  for (const node of file.nodes) {
    if (node.type !== 'agent' || (q.coordinatorNodeId && node.id !== q.coordinatorNodeId)) continue
    const shape = shapes[node.id],
      buildId = shape?.meta?.flowBuildId
    if (typeof buildId !== 'string' || shape?.props?.nodeType !== 'agent') continue
    const row = db
      .prepare(
        "SELECT body_json FROM flow_builds WHERE project_id=? AND node_id=? AND build_id=? AND source='graph'"
      )
      .get(file.meta.id, node.id, buildId) as { body_json: string } | undefined
    if (!row) continue
    try {
      const preview = JSON.parse(row.body_json) as FlowGraphPreview
      const pin = preview.sourceGraph
      if (
        !pin ||
        pin.definitionId !== q.definitionId ||
        pin.version !== q.version ||
        pin.contentHash !== q.contentHash
      )
        continue
      const version = graphCanvasVersion(db, file, node.id)
      const config = AgentNodeConfigSchema.parse(JSON.parse(shape.props.config ?? 'null'))
      if (
        preview.projectId !== file.meta.id ||
        preview.buildId !== buildId ||
        preview.nodeId !== node.id ||
        preview.coordinatorNodeId !== node.id ||
        preview.state !== 'committed' ||
        !preview.committedScopeHash ||
        !version ||
        version.diverged ||
        config.role !== 'coordinator' ||
        config.executionMode !== 'graph' ||
        canonicalFlowJson(FlowGraphSchema.parse(preview.graph)) !== canonicalFlowJson(def.graph)
      ) {
        diverged = true
        continue
      }
      matches.push({
        projectId: file.meta.id,
        coordinatorNodeId: node.id,
        buildId,
        graphVersion: file.meta.graphVersion
      })
    } catch {
      diverged = true
    }
  }
  if (matches.length > 1) return fail('FLOW_METHOD_CHOICE_REQUIRED')
  if (!matches.length) return fail(diverged ? 'FLOW_CANVAS_DIVERGED' : 'FLOW_METHOD_CANVAS_MISSING')
  return matches[0]
}
