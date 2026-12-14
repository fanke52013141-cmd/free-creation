import type Database from 'better-sqlite3'
import { cliMediaEntry } from '../../shared/cli-media-catalog'
import { promptBundleText } from '../../shared/engine/helpers'
import { featureKeyOf, modelKeyOf } from '../../shared/engine/models'
import type { FlowAssetValue } from '../../shared/agent-flow/assets'
import { videoFlowInputsValid } from '../../shared/agent-flow/video-adapter'
import { videoCapabilitiesFor } from '../../shared/video-capabilities'

interface CatalogVideo {
  protocol: string
  model_id: string
  capabilities_json: string
  metadata_json: string
}

/**
 * Agent admission is synchronous and transactional. Consult only local, verified
 * catalog metadata; no credentials, supplier command, or ambient model fallback.
 * Without that proof, legacy reference continues to require an actual reference.
 */
function acceptsEmptyReference(db: Database.Database, config: unknown): boolean {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return false
  const raw = config as { modelKey?: unknown; featureKey?: unknown }
  if (
    (raw.modelKey !== undefined && typeof raw.modelKey !== 'string') ||
    (raw.featureKey !== undefined && typeof raw.featureKey !== 'string')
  )
    return false
  const selected = modelKeyOf(config)
  const explicit = selected?.split('::')
  if (explicit && (explicit.length !== 2 || explicit.some((part) => !part))) return false
  const row = db
    .prepare(
      `
    SELECT c.protocol, m.model_id, m.capabilities_json, c.metadata_json
    FROM model_definitions m
    JOIN model_connections c ON c.id = m.connection_id
    JOIN model_validations v ON v.model_definition_id = m.id AND v.connection_id = c.id
    WHERE c.enabled = 1 AND m.enabled = 1
      AND c.protocol IN ('vidu-cli','dreamina-cli')
      AND v.operation = 'video.generate' AND v.status = 'verified'
      AND ${
        explicit
          ? 'c.id = ? AND m.model_id = ?'
          : `EXISTS (
        SELECT 1 FROM model_feature_bindings b
        WHERE b.feature_key = ? AND b.enabled = 1 AND b.connection_id = c.id
          AND b.model_definition_id = m.id AND b.operation = 'video.generate'
      )`
      }
  `
    )
    .get(...(explicit ?? [featureKeyOf(config, 'video.generate')])) as CatalogVideo | undefined
  if (!row) return false
  const entry = cliMediaEntry(row.protocol, row.model_id)
  if (
    entry?.id !== row.model_id ||
    entry.modality !== 'video' ||
    !videoCapabilitiesFor(entry.specId, entry.id).modes.includes('text')
  )
    return false
  try {
    const caps: unknown = JSON.parse(row.capabilities_json)
    if (!Array.isArray(caps) || !caps.some((item) => item?.operation === 'video.generate'))
      return false
    if (entry.specId === 'dreamina') {
      const fingerprint = JSON.parse(row.metadata_json)?.dreaminaAccountFingerprint
      if (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint)) return false
    }
  } catch {
    return false
  }
  return true
}

/** The saved canvas and resolved inputs, not caller-supplied capabilities, prove intent. */
export function admittedVideoFlowInputs(
  db: Database.Database,
  config: unknown,
  nodePrompt: string,
  inputs: { targetPortId: string; values: readonly FlowAssetValue[] }[],
  inlinePrompt?: { targetPortId: string; text: string },
  originalGrant = false
): boolean {
  const mode = (config as { mode?: unknown } | null)?.mode
  return videoFlowInputsValid(
    mode,
    inputs.map(({ targetPortId, values }) => ({
      targetPortId,
      kinds: values.map(({ kind }) => kind)
    })),
    () =>
      // This branch is only used by an already-bound task or a checked saved
      // result. Keep its original manifest even if the model is now disabled.
      originalGrant ||
      (Boolean(
        (typeof nodePrompt === 'string' && nodePrompt.trim()) ||
        (inlinePrompt?.targetPortId === 'in-text' && inlinePrompt.text.trim()) ||
        inputs.some(({ targetPortId, values }) =>
          values.some(
            (value) =>
              (targetPortId === 'in-text' &&
                (value.kind === 'text' || value.kind === 'markdown') &&
                value.text.trim()) ||
              (targetPortId === 'in-prompt' &&
                value.kind === 'json' &&
                promptBundleText(value.data))
          )
        )
      ) &&
        acceptsEmptyReference(db, config))
  )
}
