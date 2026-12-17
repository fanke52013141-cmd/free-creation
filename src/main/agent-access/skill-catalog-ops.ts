import {
  SkillCatalogRequestSchema,
  type SkillCatalog,
  type SkillCatalogRequest
} from '../../shared/skill-catalog'
import { SkillCatalogError } from '../skill-catalog'
import { DesktopAccessError } from './desktop'

type Access = (projectId: string, page: Omit<SkillCatalogRequest, 'projectId'>) => SkillCatalog
let catalogAccess: Access | undefined

/** The same active-project catalog bound by the desktop. No standalone or node-grant fallback. */
export function publishSkillCatalogAccess(access: Access | undefined): void {
  catalogAccess = access
}

export function runSkillCatalogAccess(input: unknown, active?: string | null): SkillCatalog {
  const parsed = SkillCatalogRequestSchema.safeParse(input)
  try {
    if (!parsed.success) throw new SkillCatalogError('SKILL_CATALOG_INVALID')
    if (!catalogAccess || active !== parsed.data.projectId)
      throw new SkillCatalogError('SKILL_CATALOG_PROJECT_INACTIVE')
    const { projectId, offset, limit } = parsed.data
    return catalogAccess(projectId, { offset, limit })
  } catch (error) {
    const safe =
      error instanceof SkillCatalogError
        ? error
        : new SkillCatalogError('SKILL_CATALOG_SOURCE_UNAVAILABLE')
    throw new DesktopAccessError(safe.code, false, safe.message)
  }
}
