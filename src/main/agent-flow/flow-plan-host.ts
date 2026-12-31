import type { FlowBuilderHost } from './builder-host'
import type { SqliteModelHost } from '../model-host/sqlite-model-host'
import { resolveFlowToolModelBinding } from '../model-host/flow-model-binding'
import { buildCapabilityCatalog } from '../../shared/agent-flow/capability-catalog'
import { listAllCompositeVersions } from '../store/composite.repo'
import { suggestFlowPlan } from './flow-plan-service'

/** Shared by trusted desktop and external access. No credential access or execution port. */
export function createFlowPlanHost(
  builder: FlowBuilderHost,
  catalog: SqliteModelHost,
  isActive: (id: string) => boolean
) {
  return (raw: unknown, principal: string) =>
    suggestFlowPlan(raw, principal, {
      builder,
      isActive,
      bindings: async (req) => {
        const specialistBindings = new Set<string>(),
          processingBindings = new Set<string>()
        try {
          await resolveFlowToolModelBinding(catalog, req.specialistModel, {}, 'preflight')
          specialistBindings.add(req.specialistModel)
        } catch {
          /* leave unavailable rather than selecting a fallback */
        }
        const b = await catalog.getBinding('text.process')
        let processingKey: string | undefined
        if (
          req.processingModel &&
          b?.enabled &&
          b.modelDefinitionId === req.processingModel &&
          b.target.operation === 'text.generate'
        ) {
          const m = await catalog.getModel(req.processingModel),
            c = await catalog.getConnection(b.target.connectionId)
          if (
            m?.enabled &&
            c?.enabled &&
            m.connectionId === c.id &&
            m.modelId === b.target.modelId &&
            m.validation['text.generate']?.status === 'verified' &&
            m.capabilities.some((x) => x.operation === 'text.generate')
          ) {
            processingKey = c.id + '::' + m.modelId
            processingBindings.add(processingKey)
          }
        }
        return {
          catalog: buildCapabilityCatalog(listAllCompositeVersions()),
          specialistBindings,
          processingBindings,
          processingKey
        }
      }
    })
}
