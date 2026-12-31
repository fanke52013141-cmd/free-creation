import {isStageWorkspaceEnabled} from './stage-workspace-host'
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { MethodExportInputSchema as ExportInput, MethodImportInputSchema as ImportInput } from '../../shared/agent-flow/method-contracts'
import type { FlowGraph } from '../../shared/agent-flow/flow-graph'
import type { ProjectFile } from '../../shared/types'
import type { FlowBuilderHost } from './builder-host'
import { FlowDefinitionStore } from './definition-store'
import {
  assertBoundedMethodJson,
  parseMethodPackage,
  bindMethodPackage,
  exportMethodPackage,
  type MethodBindingAdmission,
  type MethodPackage
} from './method-package'
import type { FlowGraphPreview } from '../../shared/agent-flow/flow-graph-compiler'

export interface MethodPackageHostDeps {
  readProject: (id: string) => ProjectFile | null
  isActive: (id: string) => boolean
  builder: Pick<FlowBuilderHost, 'proposeGraph'>
  // Target authority is main-owned; not a claimant in the import envelope.
  assertTargetGraph: (projectId: string, graph: FlowGraph) => Promise<void>
  admitTargetBinding: (projectId: string, ...args: Parameters<MethodBindingAdmission>) => boolean
}
/** Uses immutable definition records and ordinary graph previews. No export or
 * import operation authorizes, saves to the canvas, starts a run, or inherits a grant. */
export class MethodPackageHost {
  readonly definitions: FlowDefinitionStore
  constructor(
    private readonly db: Database.Database,
    private readonly deps: MethodPackageHostDeps
  ) {
    this.definitions = new FlowDefinitionStore(db, deps.readProject)
  }
  checkProject(id: string): void {
    if (!this.deps.isActive(id) || this.deps.readProject(id)?.meta.id !== id)
      throw Error('FLOW_PROJECT_INACTIVE')
    if(!isStageWorkspaceEnabled(this.db,id))throw Error('WORKSPACE_DISABLED')
  }
  exportVersion(raw: unknown): MethodPackage {
    const q = ExportInput.parse(raw)
    this.checkProject(q.projectId)
    const v = this.definitions.getGraph(q.projectId, q.definitionId, q.version)
    if (!v || v.contentHash !== q.contentHash) throw Error('METHOD_DEFINITION_VERSION_MISMATCH')
    return exportMethodPackage(v.graph)
  }
  inspect(projectId:string, raw:unknown):MethodPackage {
    this.checkProject(projectId)
    return parseMethodPackage(raw)
  }
  async importPreview(raw: unknown, stillAuthorized:()=>boolean=()=>true): Promise<FlowGraphPreview> {
    assertBoundedMethodJson(raw)
    const q = ImportInput.parse(raw)
    this.checkProject(q.projectId)
    // Same target/request creates the same anchor. The existing builder
    // checks exact replay before collision checks, and rejects changed arguments.
    const graphId =
      'method_' +
      createHash('sha256')
        .update(JSON.stringify([q.projectId, q.requestId]))
        .digest('hex')
        .slice(0, 32)
    const graph = bindMethodPackage(q.methodPackage, q.bindings, graphId, (s, v) =>
      this.deps.admitTargetBinding(q.projectId, s, v)
    )
    await this.deps.assertTargetGraph(q.projectId,graph)
    this.checkProject(q.projectId)
    if(!stillAuthorized()) throw Error('FLOW_SENDER_REJECTED')
    return this.deps.builder.proposeGraph({ projectId: q.projectId, requestId: q.requestId, graph, methodPreview:true })
  }
}
