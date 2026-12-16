import {
  PiCapabilityScopeSchema,
  PiExternalMutationSchema,
  type PiCapabilityCatalog,
  type PiCapabilityRequest
} from '../../shared/pi-capabilities'
import { normalizeError } from '../pi-capabilities/errors'
import { DesktopAccessError } from './desktop'

type Access = (request: PiCapabilityRequest) => Promise<PiCapabilityCatalog>
let access: Access | undefined
/** Share the desktop authority, never a headless fallback or a second set of grants. */
export function publishPiAccess(next: Access | undefined): void {
  access = next
}
export async function runPiAccess(
  operationId: 'pi.capability.list' | 'pi.capability.configure',
  input: Record<string, unknown>,
  active?: string | null
): Promise<unknown> {
  const request =
    operationId === 'pi.capability.list'
      ? { ...PiCapabilityScopeSchema.parse(input), action: 'list' as const }
      : PiExternalMutationSchema.parse(input.request)
  if (!access || active !== request.projectId || request.projectId !== input.projectId)
    throw new DesktopAccessError('ACTIVE_PROJECT_REQUIRED')
  if (request.action === 'test-server' && input.confirmNetwork !== true)
    throw new DesktopAccessError('NETWORK_CONFIRM_REQUIRED')
  try {
    const { binding, skills, servers } = await access(request)
    return {
      binding,
      skills: skills.map(
        ({ id, version, name, contentHash, enabled, trusted, installed, resources }) => ({
          id,
          version,
          name,
          contentHash,
          enabled,
          trusted,
          installed,
          resourceCount: resources.length
        })
      ),
      servers: servers.map(({ serverId, name, transport, enabled, tools }) => ({
        serverId,
        name,
        transport,
        enabled,
        tools: tools.map(({ name, contentHash }) => ({ name, contentHash }))
      }))
    }
  } catch (error) {
    const safe = normalizeError(error)
    throw new DesktopAccessError(safe.code, false, safe.message)
  }
}
