import type { FlowCommandGrant } from './commands'
import type { ContractInputMap } from '../engine/inputs'
import { computeInputFingerprint } from '../engine/input-fingerprint'
import { parseStoredNodeValue, type NodeValue } from '../engine/values'
import {
  HumanTaskBindingSchema,
  HumanTaskValueSchema,
  type HumanTaskBinding,
  type HumanTaskInstance,
  type HumanTaskValue
} from './node-contracts'
import { sameHumanAssignment } from './human-task-submission'
import type { ContextManifest, ContextManifestEntry } from './stage-contracts'

export function humanTaskContext(
  grant: FlowCommandGrant & { humanTaskInputManifest?: ContextManifest }
): Pick<
  import('../engine/executor-types').NodeExecutionContext,
  'humanTaskScope' | 'humanTaskCommand' | 'humanTaskInputManifest'
> {
  if (!grant.command.scopedHumanTask) return {}
  return {
    humanTaskScope: grant.command.taskId,
    humanTaskCommand: grant.command,
    humanTaskInputManifest: grant.humanTaskInputManifest
  }
}

interface HumanTaskViewEntry {
  title: string
  value: NodeValue
}

function selected(entry: ContextManifestEntry): NodeValue {
  if (entry.kind === 'text' || entry.kind === 'markdown') {
    const text = entry.value
    if (typeof text === 'string') return { kind: entry.kind, text }
    if (
      !entry.path &&
      typeof text === 'object' &&
      text &&
      'text' in text &&
      typeof text.text === 'string'
    )
      return { kind: entry.kind, text: text.text }
  }
  if (entry.kind !== 'json' && !entry.path) {
    const media = parseStoredNodeValue(JSON.stringify(entry.value))
    if (media && media.kind === entry.kind) return media
  }
  return { kind: 'json', data: entry.value }
}

// A local corruption check, not an authorization token. The host independently pins the
// complete snapshot with SHA-256, and the executor verifies it against the resumed grant.
function viewFingerprint(entries: HumanTaskViewEntry[]): string {
  return computeInputFingerprint({
    contractVersion: 1,
    config: '{}',
    text: JSON.stringify(entries),
    sources: []
  })
}

/** Only the verified grant may populate a managed human view. No editor lookup, no mutable source. */
export function humanTaskWaitView(
  nodeId: string,
  binding: HumanTaskBinding,
  inputs: ContractInputMap,
  manifest?: ContextManifest
): string {
  const entries: HumanTaskViewEntry[] = []
  if (manifest) {
    for (const entry of manifest.entries) {
      entries.push({
        title:
          entry.purpose?.trim() || [entry.sourceStageKey, entry.path].filter(Boolean).join(' · '),
        value: selected(entry)
      })
    }
  } else {
    for (const [port, packets] of inputs) {
      for (const packet of packets) {
        entries.push({ title: [packet.source.nodeId, port].join(' · '), value: packet.value })
      }
    }
  }
  return JSON.stringify({ nodeId, binding, entries, fingerprint: viewFingerprint(entries) })
}

export type HumanTaskViewState =
  | { status: 'unassigned' | 'unavailable'; entries: [] }
  | { status: 'ready'; entries: HumanTaskViewEntry[] }

/**
 * Read only the managed snapshot. A valid [] is different from a missing or corrupt
 * assignment; neither case ever permits falling back to the live canvas.
 */
export function readHumanTaskViewState(
  raw: unknown,
  instance: HumanTaskInstance | null
): HumanTaskViewState {
  if (instance?.status !== 'pending' || !instance.binding)
    return { status: 'unassigned', entries: [] }
  const unavailable: HumanTaskViewState = { status: 'unavailable', entries: [] }
  if (typeof raw !== 'string' || !raw.trim()) return unavailable
  try {
    const view = JSON.parse(raw)
    const binding = HumanTaskBindingSchema.parse(view.binding)
    if (
      instance.nodeId !== view.nodeId ||
      instance.scope !== binding.taskId ||
      binding.waitRevision !== instance.revision ||
      instance.binding.waitRevision !== instance.revision ||
      !sameHumanAssignment(instance.binding, binding) ||
      !Array.isArray(view.entries) ||
      view.entries.length > 128 ||
      (view.fingerprint !== undefined && view.fingerprint !== viewFingerprint(view.entries))
    )
      return unavailable
    const entries: HumanTaskViewEntry[] = []
    for (const entry of view.entries) {
      const value = parseStoredNodeValue(JSON.stringify(entry.value))
      if (!value || typeof entry.title !== 'string' || !entry.title.trim()) return unavailable
      entries.push({ title: entry.title, value })
    }
    return { status: 'ready', entries }
  } catch {
    return unavailable
  }
}

export function readHumanTaskView(
  raw: unknown,
  instance: HumanTaskInstance | null
): HumanTaskViewEntry[] {
  return readHumanTaskViewState(raw, instance).entries
}

export function readHumanTaskDraft(raw: unknown): HumanTaskValue | undefined {
  if (typeof raw !== 'string' || !raw) return undefined
  try {
    return HumanTaskValueSchema.parse(JSON.parse(raw).value)
  } catch {
    return undefined
  }
}
