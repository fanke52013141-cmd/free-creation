import { canonicalCompositeJson, type CompositeManifest } from '@shared/composite/manifest'
import type { CompositeDraftRecord, CompositeVersionRecord } from '@shared/composite/types'

type Api = Pick<typeof window.api.composite, 'validate' | 'draftSave' | 'draftGet' | 'publish' | 'versionGet'>
type Stage = '校验中…' | '保存草稿中…' | '加入节点库中…' | '核对保存结果中…'
interface Unconfirmed {
  phase: 'draft' | 'publish'
  manifest: CompositeManifest
  key: string
  expectedRevision: number
}
export interface SaveJournal {
  draft?: { id: string; revision: number; key: string }
  unconfirmed?: Unconfirmed
}
function sameDraft(value: CompositeDraftRecord | null, entry: Unconfirmed): boolean {
  return Boolean(value && value.capabilityId === entry.manifest.capabilityId &&
    value.revision === entry.expectedRevision + 1 && canonicalCompositeJson(value.manifest) === entry.key)
}
function samePublished(value: CompositeVersionRecord | null, entry: Unconfirmed): boolean {
  return Boolean(value && value.capabilityId === entry.manifest.capabilityId &&
    value.version === entry.manifest.version && canonicalCompositeJson(value.manifest) === entry.key)
}

/** One dialog, one journal. Never retry an unacknowledged write until its exact artifact is read. */
export async function commitFirstComposite(
  api: Api, edited: CompositeManifest, journal: SaveJournal, stage: (value: Stage) => void
): Promise<void> {
  const key = canonicalCompositeJson(edited)
  if (journal.unconfirmed) {
    const entry = journal.unconfirmed
    stage('核对保存结果中…')
    let conflict = ''
    try {
      if (entry.phase === 'draft') {
        const stored = await api.draftGet(entry.manifest.capabilityId)
        if (!stored.ok) throw new Error(stored.error.message)
        if (sameDraft(stored.data, entry))
          journal.draft = { id: entry.manifest.capabilityId, revision: stored.data!.revision, key: entry.key }
        else if (stored.data && stored.data.revision !== entry.expectedRevision && edited.capabilityId === entry.manifest.capabilityId)
          conflict = '草稿在其他位置已变更，未覆盖。请另用节点流 ID 或从节点库打开已有草稿。'
      } else {
        const stored = await api.versionGet({ capabilityId: entry.manifest.capabilityId, version: entry.manifest.version })
        if (!stored.ok) throw new Error(stored.error.message)
        if (samePublished(stored.data, entry) && entry.key === key) {
          delete journal.unconfirmed
          return
        }
        if (stored.data && stored.data.capabilityId === edited.capabilityId && stored.data.version === edited.version &&
          canonicalCompositeJson(stored.data.manifest) !== key)
          conflict = '此版本已包含不同内容，未覆盖。请改用新版本号。'
      }
      if (!conflict) delete journal.unconfirmed
    } catch {
      throw new Error('上次保存的结果仍待核对，未重复提交。请稍后重试。')
    }
    if (conflict) throw new Error(conflict)
  }

  stage('校验中…')
  const validated = await api.validate({ manifest: edited })
  if (!validated.ok) throw new Error(validated.error.message)
  if (!validated.data.ok) throw new Error(validated.data.issues.map((issue) => issue.message).join('；'))
  if (journal.draft?.key !== key) {
    stage('保存草稿中…')
    const expectedRevision = journal.draft?.id === edited.capabilityId ? journal.draft.revision : 0
    const entry: Unconfirmed = { phase: 'draft', manifest: edited, key, expectedRevision }
    journal.unconfirmed = entry
    let draft
    try {
      draft = await api.draftSave({ manifest: edited, expectedRevision })
    } catch {
      throw new Error('尚未收到草稿回执；重试时先核对落库状态，不会直接重复保存。')
    }
    if (!draft.ok) throw new Error(draft.error.message)
    if (!sameDraft(draft.data, entry)) throw new Error('草稿回执与本次内容不一致，尚未发布。')
    journal.draft = { id: edited.capabilityId, revision: draft.data.revision, key }
    delete journal.unconfirmed
  }
  stage('加入节点库中…')
  const expectedRevision = journal.draft.revision
  const entry: Unconfirmed = { phase: 'publish', manifest: edited, key, expectedRevision }
  journal.unconfirmed = entry
  let published
  try {
    published = await api.publish({ manifest: edited, expectedRevision })
  } catch {
    throw new Error('草稿已保存，尚未收到加入节点库的回执。重试时会先核对，不会重复创建版本。')
  }
  if (!published.ok) throw new Error(`草稿已保存，尚未确认加入节点库：${published.error.message}`)
  if (!samePublished(published.data.record, entry)) throw new Error('版本回执与本次内容不一致，请重试核对。')
  delete journal.unconfirmed
}
