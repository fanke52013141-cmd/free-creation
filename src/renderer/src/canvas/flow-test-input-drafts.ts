import type { Editor } from 'tldraw'
import type { PortType } from '@shared/types'
import {
  AgentNodeConfigSchema, HumanTaskNodeConfigSchema, ReviewNodeConfigSchema, StateMachineNodeConfigSchema
} from '@shared/agent-flow/node-contracts'
import type { NodeCardShape } from './NodeCardShape'

export const TEST_INPUTS_KEY = '_testInputs'
export type TestDraft = { type: PortType; value: string }
type TestDrafts = Partial<Record<string, TestDraft>>
export const TEST_INPUT_TYPES: readonly PortType[] = [
  'text', 'markdown', 'json', 'camera', 'image', 'video', 'audio', 'file'
]
const CONFIG_SCHEMAS = {
  agent: AgentNodeConfigSchema, 'human-task': HumanTaskNodeConfigSchema,
  'ai-review': ReviewNodeConfigSchema, 'state-machine': StateMachineNodeConfigSchema
}
type FlowTestNode = keyof typeof CONFIG_SCHEMAS
export function isFlowTestNode(type: string): type is FlowTestNode {
  return Object.prototype.hasOwnProperty.call(CONFIG_SCHEMAS, type)
}
export function readSavedTestInputs(config: string): TestDrafts {
  const result: TestDrafts = Object.create(null)
  try {
    const saved: unknown = JSON.parse(config || '{}')?.[TEST_INPUTS_KEY]
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      for (const [portId, entry] of Object.entries(saved)) {
        if (!entry || typeof entry !== 'object') continue
        const { type, value } = entry as Partial<TestDraft>
        if (typeof value === 'string') {
          result[portId] = { type: type && TEST_INPUT_TYPES.includes(type) ? type : 'text', value }
        }
      }
    }
  } catch {
    // Invalid formal config is not silently replaced by a test draft.
  }
  return result
}

/** Grandfather just the exact UI-owned key, and only if every other field passes its strict schema. */
export function removeLegacyFlowTestInputs(nodeType: string, config: unknown): string | null {
  if (!isFlowTestNode(nodeType) || typeof config !== 'string' || !config.includes(TEST_INPUTS_KEY)) return null
  try {
    const raw: unknown = JSON.parse(config)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
        !Object.prototype.hasOwnProperty.call(raw, TEST_INPUTS_KEY)) return null
    const { [TEST_INPUTS_KEY]: discarded, ...formal } = raw as Record<string, unknown>
    void discarded
    return CONFIG_SCHEMAS[nodeType].safeParse(formal).success ? JSON.stringify(formal) : null
  } catch {
    return null
  }
}

const MAX_SESSION_NODES = 128
const volatileDrafts = new WeakMap<Editor, Map<string, TestDrafts>>()
const scope = (projectId: string, shape: NodeCardShape): string =>
  JSON.stringify([projectId, shape.id, shape.props.nodeType])

export function readFlowTestDrafts(editor: Editor, projectId: string, shape: NodeCardShape): TestDrafts {
  return volatileDrafts.get(editor)?.get(scope(projectId, shape)) ??
    readSavedTestInputs(shape.props.config)
}

function cacheDrafts(editor: Editor, key: string, drafts: TestDrafts): void {
  const cache = volatileDrafts.get(editor) ?? new Map<string, TestDrafts>()
  cache.delete(key)
  cache.set(key, drafts)
  if (cache.size > MAX_SESSION_NODES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  volatileDrafts.set(editor, cache)
}

export function writeFlowTestDraft(
  editor: Editor, projectId: string, shape: NodeCardShape, portId: string, draft: TestDraft
): void {
  cacheDrafts(editor, scope(projectId, shape), {
    ...readFlowTestDrafts(editor, projectId, shape), [portId]: draft
  })
}

/** Recover old projects without loosening runtime/IPC schemas or changing the formal fields. */
export function migrateLegacyFlowTestInputs(editor: Editor, projectId: string): void {
  const replacements = editor.store.allRecords().flatMap((row) => {
    if (row.typeName !== 'shape' || row.type !== 'node-card') return []
    const shape = row as NodeCardShape
    const config = removeLegacyFlowTestInputs(shape.props.nodeType, shape.props.config)
    if (config === null) return []
    const key = scope(projectId, shape)
    if (!volatileDrafts.get(editor)?.has(key)) cacheDrafts(editor, key, readSavedTestInputs(shape.props.config))
    return [{ id: shape.id, type: 'node-card' as const, props: { config } }]
  })
  if (replacements.length) editor.run(() => editor.updateShapes(replacements), { history: 'ignore' })
}
