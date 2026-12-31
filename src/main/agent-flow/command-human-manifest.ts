import type Database from 'better-sqlite3'
import type { ProjectFile } from '../../shared/types'
import {
  ContextManifestSchema,
  contextManifestBlocking,
  validCompiledContextManifest,
  type ContextManifest
} from '../../shared/agent-flow/context-manifest'
import { FlowCommandError, type NodeExecuteCommand } from '../../shared/agent-flow/commands'
import type { CoordinationRun } from './coordination-store'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'

function reject(): never {
  throw new FlowCommandError('FLOW_INPUT_PLAN_INTEGRITY_INVALID', 'human-input')
}

/**
 * V1 display only. Load the exact child's stored view, never a renderer-supplied manifest,
 * a sibling's context, or a reconstructed value from the current canvas. The command's
 * historical fixed refs keep their V1 meaning. V2 never uses this helper's fallback.
 */
export function legacyHumanInputManifest(
  db: Database.Database,
  project: ProjectFile,
  command: NodeExecuteCommand
): ContextManifest | undefined {
  const { projectId, targetNodeId, agentNodeId, taskId, parentCoordinatorTaskId } = command
  if (
    command.effectiveInputPlanHash ||
    project.nodes.find((node) => node.id === targetNodeId)?.type !== 'human-task'
  )
    return undefined
  try {
    const owner = (nodeId: string): string | undefined =>
      (
        db
          .prepare('SELECT task_id FROM flow_coordination_scope WHERE project_id=? AND node_id=?')
          .get(projectId, nodeId) as { task_id: string } | undefined
      )?.task_id
    const parent = owner(targetNodeId) ?? parentCoordinatorTaskId
    if (!parent) {
      if (command.scopedHumanTask) reject()
      return undefined
    }
    const row = db
      .prepare('SELECT body_json FROM flow_coordination_runs WHERE project_id=? AND task_id=?')
      .get(projectId, parent) as { body_json: string } | undefined
    if (!row) reject()
    const run = JSON.parse(row.body_json) as CoordinationRun
    const stage = run.config?.graph?.nodes.find((node) => node.nodeId === targetNodeId)
    const children = run.children.filter((child) => child.taskId === taskId)
    if (stage && 'scopedInputs' in stage && stage.scopedInputs) reject()
    if (stage?.kind !== 'human-task' && !command.scopedHumanTask) return undefined
    if (
      stage?.kind !== 'human-task' ||
      run.state !== 'running' ||
      !command.scopedHumanTask ||
      parent !== parentCoordinatorTaskId ||
      owner(agentNodeId) !== parent ||
      owner(targetNodeId) !== parent ||
      run.projectId !== projectId ||
      run.taskId !== parent ||
      run.nodeId !== agentNodeId ||
      children.length !== 1 ||
      children[0].nodeId !== targetNodeId ||
      !['ready', 'waiting'].includes(children[0].state) ||
      run.children.findLast((item) => item.nodeId === targetNodeId) !== children[0]
    )
      reject()
    // Retain compatibility with earlier V1 command snapshots, but never replace inputs
    // or add an unselected edge after a managed human wait has been created.
    const child = children[0]
    if (
      child.humanTaskInputs &&
      (canonicalFlowJson(child.humanTaskInputs) !== canonicalFlowJson(command.inputs) ||
        canonicalFlowJson(child.routedInputEdgeIds ?? null) !==
          canonicalFlowJson(command.routedInputEdgeIds ?? null))
    )
      reject()
    if (!stage.inputs) return undefined
    // The coordinator stores large manifests in a side table. Read only this child.
    const stored = db
      .prepare(
        'SELECT manifest_json FROM flow_coordination_contexts WHERE project_id=? AND task_id=? AND child_task_id=?'
      )
      .get(projectId, parent, taskId) as { manifest_json: string } | undefined
    if (stored && children[0].contextManifest) reject()
    const manifest = ContextManifestSchema.parse(
      stored ? JSON.parse(stored.manifest_json) : children[0].contextManifest
    )
    const declared = stage.inputs
    const selects = (
      selector: (typeof declared.selectors)[number],
      entry: ContextManifest['entries'][number]
    ): boolean =>
      selector.sourceStageKey === entry.sourceStageKey &&
      selector.path === entry.path &&
      selector.required === entry.required &&
      (selector.purpose || undefined) === entry.purpose
    const projectEntryAllowed = (
      entry: ContextManifest['entries'][number]
    ): boolean =>
      Boolean(declared.projectContext) &&
      entry.sourceStageKey === 'project:creative' &&
      !entry.required &&
      (entry.path === 'brief' ||
        (entry.path.startsWith('anchors.') &&
          declared.projectContext!.anchorIds.includes(entry.path.slice('anchors.'.length))))
    const authorized =
      manifest.entries.every(
        (entry) =>
          declared.selectors.some((selector) => selects(selector, entry)) ||
          projectEntryAllowed(entry)
      ) ||
      (declared.overflow === 'summarize' &&
        declared.summarySelector &&
        manifest.entries.every((entry) => selects(declared.summarySelector!, entry))) ||
      (declared.overflow === 'ask-human' &&
        manifest.entries.length === 1 &&
        manifest.entries[0].sourceStageKey === 'human:context' &&
        manifest.entries[0].path === 'text' &&
        manifest.entries[0].kind === 'text' &&
        manifest.entries[0].required &&
        typeof manifest.entries[0].value === 'string')
    if (
      !authorized ||
      manifest.stageKey !== targetNodeId ||
      manifest.budget.limitBytes !== declared.budgetBytes ||
      contextManifestBlocking(manifest) ||
      !validCompiledContextManifest(manifest)
    )
      reject()
    return manifest
  } catch {
    // Do not surface raw JSON or a parser issue containing input text.
    reject()
  }
}
