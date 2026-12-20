import {
  DEFAULT_PROJECT_CONCURRENCY,
  MAX_PROJECT_CONCURRENCY,
  generationConcurrencyKey,
  normalizeProjectConcurrency
} from '../../shared/engine/generation-concurrency'
import { getDb, getSetting, setSetting } from './db'
import { emitDomainEvent } from '../diagnostics/ipc-domain-events'

const projectIdPattern = /^[a-zA-Z0-9_-]{1,80}$/
const observers = new Set<(projectId: string, limit: number) => void>()

export class ProjectConcurrencyError extends Error {
  constructor(readonly code: 'INVALID_INPUT' | 'NOT_FOUND') {
    super(code)
  }
}

/** Runtime lookup. Anonymous SDK tasks retain the process/connection envelope. */
export function readProjectConcurrency(projectId?: string): number {
  if (!projectId || !projectIdPattern.test(projectId)) return DEFAULT_PROJECT_CONCURRENCY
  const stored = getSetting(generationConcurrencyKey(projectId))
  return normalizeProjectConcurrency(stored === null ? undefined : Number(stored))
}

function requireProject(projectId: string): void {
  if (typeof projectId !== 'string' || !projectIdPattern.test(projectId))
    throw new ProjectConcurrencyError('INVALID_INPUT')
  if (!getDb().prepare('SELECT 1 FROM projects WHERE id = ? AND deleted = 0').get(projectId))
    throw new ProjectConcurrencyError('NOT_FOUND')
}

export function getProjectConcurrency(projectId: string): number {
  requireProject(projectId)
  return readProjectConcurrency(projectId)
}

function report(projectId: string, status: 'success' | 'failed', limit?: number): void {
  try {
    emitDomainEvent(`project.generation_concurrency.${status === 'success' ? 'saved' : 'failed'}`,
      status === 'success' ? '项目模型任务额度已保存' : '项目模型任务额度未保存',
      { context: { projectId, correlationMissing: true }, status, attributes: { phase: 'write', limit } })
  } catch {
    // Diagnostics cannot change the outcome of a committed local preference.
  }
}

export function setProjectConcurrency(projectId: string, limit: number): number {
  let changed = false
  try {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PROJECT_CONCURRENCY)
      throw new ProjectConcurrencyError('INVALID_INPUT')
    const db = getDb()
    db.transaction(() => {
      const previous = getProjectConcurrency(projectId)
      changed = previous !== limit
      if (changed) setSetting(generationConcurrencyKey(projectId), String(limit))
    }).immediate()
  } catch (error) {
    if (typeof projectId === 'string' && projectIdPattern.test(projectId))
      report(projectId, 'failed')
    throw error
  }
  if (changed) {
    report(projectId, 'success', limit)
    for (const observer of observers) {
      try {
        observer(projectId, limit)
      } catch {
        // A closed window does not invalidate the committed setting.
      }
    }
  }
  return limit
}

export function onProjectConcurrencyChanged(observer: (projectId: string, limit: number) => void): () => void {
  observers.add(observer)
  return () => { observers.delete(observer) }
}
