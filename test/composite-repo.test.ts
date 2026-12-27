import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { planCompositeInputBindings } from '../src/shared/composite/runtime'
import { nodeContract } from '../src/shared/agent-access/node-contracts'
import { canonicalCompositeJson, type CompositeGraphNode, type CompositeManifest } from '../src/shared/composite/manifest'

const fixture = vi.hoisted(() => ({ db: null as unknown as Database.Database }))
vi.mock('../src/main/store/db', () => ({ getDb: () => fixture.db }))

import {
  archiveCompositeCapability,
  deleteCompositeDraft,
  getCompositeCapability,
  getCompositeDraft,
  getCompositeVersion,
  getVerifiedCompositeVersion,
  listAllCompositeVersions,
  listCompositeCapabilities,
  publishCompositeVersion,
  saveCompositeDraft,
  verifyCompositeVersion
} from '../src/main/store/composite.repo'

/** Old persisted bytes: never republished as though text@1 and image-gen@1 were current. */
function historicalManifest(patch: Partial<CompositeManifest> = {}): CompositeManifest {
  return {
    schemaVersion: 1,
    runtimeVersion: 2,
    capabilityId: 'character-design',
    version: '1.0',
    name: '人物设计',
    description: '输入人物要求，输出人物设计图',
    tags: ['人物'],
    inputs: [
      {
        id: 'requirements',
        label: '人物要求',
        type: 'text',
        required: true,
        cardinality: 'one',
        targets: [{ nodeId: 'requirements', portId: 'in-text' }]
      }
    ],
    outputs: [
      {
        id: 'portrait',
        label: '人物设计图',
        type: 'image',
        required: true,
        cardinality: 'one',
        source: { nodeId: 'generate-image', portId: 'out-image' }
      }
    ],
    graph: {
      nodes: [
        {
          id: 'requirements',
          nodeType: 'text',
          contractVersion: 1,
          title: '人物要求',
          dx: 0,
          dy: 0,
          w: 340,
          h: 260,
          ports: [
            { id: 'in-text', name: '人物要求', dir: 'in', type: 'text', required: true, cardinality: 'one' },
            { id: 'out-text', name: '文本', dir: 'out', type: 'text', required: true, cardinality: 'one' }
          ]
        },
        {
          id: 'generate-image',
          nodeType: 'image-gen',
          contractVersion: 1,
          title: '生成人物图',
          dx: 380,
          dy: 0,
          w: 340,
          h: 260,
          ports: [
            { id: 'in-prompt', name: '提示词', dir: 'in', type: 'text', required: true, cardinality: 'one' },
            { id: 'out-image', name: '人物设计图', dir: 'out', type: 'image', required: true, cardinality: 'one' }
          ]
        }
      ],
      edges: [
        {
          from: { nodeId: 'requirements', portId: 'out-text' },
          to: { nodeId: 'generate-image', portId: 'in-prompt' }
        }
      ]
    },
    dependencies: [
      { kind: 'node', id: 'text', contractVersion: 1 },
      { kind: 'node', id: 'image-gen', contractVersion: 1 }
    ],
    ...patch
  }
}

/** New writes use the real exported registry, including the current text input on image-gen. */
function manifest(patch: Partial<CompositeManifest> = {}): CompositeManifest {
  const older = historicalManifest()
  const nodes = older.graph.nodes.map((node): CompositeGraphNode => {
    const contract = nodeContract(node.nodeType)
    if (!contract) throw new Error('Expected current node contract: ' + node.nodeType)
    const ports = [...contract.ports.in, ...contract.ports.out].map(({ schema, ...port }) => {
      const [id, version] = schema?.split('@') ?? []
      return {
        id: port.id,
        name: port.name ?? port.id,
        dir: port.dir,
        type: port.type as CompositeManifest['inputs'][number]['type'],
        required: port.required,
        cardinality: port.cardinality,
        ...(id ? { schemaRef: { id, version: Number(version) } } : {})
      }
    })
    return { ...node, contractVersion: contract.contractVersion, ports }
  })
  return {
    ...older,
    graph: {
      nodes,
      edges: [{ from: { nodeId: 'requirements', portId: 'out-text' },
        to: { nodeId: 'generate-image', portId: 'in-text' } }]
    },
    dependencies: nodes.map((node) => ({
      kind: 'node' as const, id: node.nodeType, contractVersion: node.contractVersion
    })),
    ...patch
  }
}

beforeEach(() => {
  fixture.db = new Database(':memory:')
  fixture.db.exec(`
    CREATE TABLE composite_capabilities (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '[]', latest_version TEXT, archived INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE composite_versions (
      capability_id TEXT NOT NULL, version TEXT NOT NULL, manifest TEXT NOT NULL,
      content_hash TEXT NOT NULL, published_at INTEGER NOT NULL,
      published_by TEXT NOT NULL DEFAULT 'local',
      PRIMARY KEY (capability_id, version)
    );
    CREATE TABLE composite_drafts (
      capability_id TEXT PRIMARY KEY, manifest TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
    );
  `)
})
afterEach(() => {
  fixture.db.close()
})

describe('组合能力存储（P1）', () => {
  it('草稿 revision 自增，过期修订被拒绝', async () => {
    const first = await saveCompositeDraft(manifest())
    expect(first.revision).toBe(1)
    expect(getCompositeDraft('character-design')?.manifest.name).toBe('人物设计')
    const second = await saveCompositeDraft(manifest({ name: '人物设计 2' }), 1)
    expect(second.revision).toBe(2)
    await expect(saveCompositeDraft(manifest({ name: '冲突' }), 1)).rejects.toThrow('修订冲突')
    expect(deleteCompositeDraft('character-design')).toBe(true)
    expect(getCompositeDraft('character-design')).toBeNull()
  })

  it('W1：发布不可变、同内容幂等、版本必须递增，失败保留草稿', async () => {
    const published = await publishCompositeVersion(manifest())
    expect(published.created).toBe(true)
    expect(published.record.contentHash).toMatch(/^[a-f0-9]{64}$/)
    const repeat = await publishCompositeVersion(manifest())
    expect(repeat.created).toBe(false)

    // 同版本不同内容拒绝覆盖，旧版本内容与摘要保持原样。
    await expect(
      publishCompositeVersion(manifest({ name: '修改后的人物设计' }))
    ).rejects.toMatchObject({ code: 'VERSION_IMMUTABLE' })
    expect(getCompositeVersion('character-design', '1.0')?.manifest.name).toBe('人物设计')

    // 新版本必须大于当前最新。
    await expect(publishCompositeVersion(manifest({ version: '1.1' }))).resolves.toMatchObject({
      record: { version: '1.1' }
    })
    const breaking = manifest({ version: '1.2' })
    breaking.outputs[0].required = !breaking.outputs[0].required
    await expect(publishCompositeVersion(breaking)).rejects.toMatchObject({
      code: 'PUBLISH_INVALID',
      details: { issues: [expect.objectContaining({ code: 'MAJOR_VERSION_REQUIRED' })] }
    })
    await expect(publishCompositeVersion(manifest({ version: '2.0' }))).resolves.toMatchObject({
      created: true
    })
    await expect(
      publishCompositeVersion(manifest({ version: '2.0', name: '覆盖 2.0' }))
    ).rejects.toMatchObject({ code: 'VERSION_IMMUTABLE' })
    expect(getCompositeVersion('character-design', '1.0')?.manifest.name).toBe('人物设计')
    expect(getCompositeVersion('character-design', '2.0')?.manifest.version).toBe('2.0')
    expect(listCompositeCapabilities()[0].latestVersion).toBe('2.0')
    await expect(verifyCompositeVersion('character-design', '1.0')).resolves.toEqual({ ok: true })

    // expectedRevision 过期时拒绝发布，草稿仍保留。
    const draft = await saveCompositeDraft(manifest({ version: '3.0' }))
    await expect(
      publishCompositeVersion(manifest({ version: '3.0' }), {
        expectedRevision: draft.revision - 1
      })
    ).rejects.toMatchObject({ code: 'DRAFT_REVISION_CONFLICT' })
    expect(getCompositeDraft('character-design')?.revision).toBe(draft.revision)
    expect(getCompositeVersion('character-design', '3.0')).toBeNull()
  })

  it('按名称/标签搜索，归档后默认不可见但版本仍可读', async () => {
    await publishCompositeVersion(manifest())
    expect(listCompositeCapabilities({ query: '人物' })).toHaveLength(1)
    expect(listCompositeCapabilities({ query: '不存在的名字' })).toHaveLength(0)
    expect(archiveCompositeCapability('character-design')).toBe(true)
    expect(listCompositeCapabilities()).toHaveLength(0)
    expect(listCompositeCapabilities({ includeArchived: true })).toHaveLength(1)
    expect(getCompositeVersion('character-design', '1.0')).not.toBeNull()
  })

  it('损坏 manifest 不能保存或发布', async () => {
    const bad = manifest()
    bad.graph.nodes = []
    await expect(saveCompositeDraft(bad)).rejects.toThrow('组合契约无效')
    await expect(publishCompositeVersion(bad)).rejects.toThrow('组合契约无效')
  })

  it('501 个固定版本缺省全部可读，只有显式展示 limit 才截断', () => {
    const insert = fixture.db.prepare(`INSERT INTO composite_versions
      (capability_id,version,manifest,content_hash,published_at,published_by)
      VALUES (?,?,?,?,?,?)`)
    fixture.db.transaction(() => {
      for (let index = 0; index <= 500; index++) {
        const version = `1.${index}`
        const snapshot = historicalManifest({ capabilityId: 'versioned-flow', version })
        const hash = createHash('sha256').update(canonicalCompositeJson(snapshot)).digest('hex')
        insert.run('versioned-flow', version, JSON.stringify(snapshot), hash, index + 1, 'acceptance-fixture')
      }
    })()
    const all = listAllCompositeVersions()
    expect(all).toHaveLength(501)
    expect(all[0]?.version).toBe('1.500')
    expect(all.at(-1)?.version).toBe('1.0')
    const display = listAllCompositeVersions(500)
    expect(display).toHaveLength(500)
    expect(display.some((item) => item.version === '1.0')).toBe(false)
    expect(all.some((item) => item.version === '1.0')).toBe(true)
  })
})

describe('节点流持久化与发布摘要', () => {
  it('持久化规范化内容与摘要完全一致，复核成功且重发幂等', async () => {
    const withWhitespace = manifest({ name: '  人物设计  ' })
    withWhitespace.graph.nodes[0].title = '  角色卡  '
    withWhitespace.inputs[0].description = undefined
    const first = await publishCompositeVersion(withWhitespace)
    const saved = getCompositeVersion(first.record.capabilityId, first.record.version)
    expect(saved?.manifest.graph.nodes[0].title).toBe('角色卡')
    expect(saved?.manifest.inputs[0]).not.toHaveProperty('description')
    expect(saved?.contentHash).toBe(first.record.contentHash)
    expect(await verifyCompositeVersion(first.record.capabilityId, first.record.version)).toEqual({ ok: true })
    expect((await publishCompositeVersion(saved!.manifest)).created).toBe(false)
  })

  it('验证真实存储的正文，不相信未随正文更新的摘要；旧版的空白原样保留', async () => {
    const snapshot = historicalManifest({ name: '  旧版人物设计  ' })
    await expect(publishCompositeVersion(snapshot)).rejects.toMatchObject({
      code: 'PUBLISH_INVALID',
      details: { issues: expect.arrayContaining([
        expect.objectContaining({ code: 'NODE_CONTRACT_VERSION_UNAVAILABLE' })
      ]) }
    })
    const { capabilityId, version } = snapshot
    const rawHash = createHash('sha256').update(canonicalCompositeJson(snapshot)).digest('hex')
    fixture.db.prepare(`INSERT INTO composite_versions
      (capability_id,version,manifest,content_hash,published_at) VALUES (?,?,?,?,?)`)
      .run(capabilityId, version, JSON.stringify(snapshot), rawHash, 1)
    expect(getVerifiedCompositeVersion(capabilityId, version)?.manifest.name).toBe(snapshot.name)
    expect(await verifyCompositeVersion(capabilityId, version)).toEqual({ ok: true })
    fixture.db.prepare('UPDATE composite_versions SET manifest=? WHERE capability_id=? AND version=?')
      .run(JSON.stringify({ ...snapshot, name: '未曾发布' }), capabilityId, version)
    expect(getVerifiedCompositeVersion(capabilityId, version)).toBeNull()
    expect(await verifyCompositeVersion(capabilityId, version)).toMatchObject({ ok: false })
    expect(getCompositeVersion(capabilityId, version)?.contentHash).toBe(rawHash)
  })

  it('已发布搜索在同一时间写入时稳定分页，按字面匹配百分号和下划线', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(12345)
    const ids = Array.from({ length: 128 }, (_, index) => `flow-${String(index).padStart(3, '0')}`)
    try {
      for (const capabilityId of ids) {
        const name = capabilityId === ids[0] ? '标题 %_ 关键字' : '标题 other 关键字'
        await publishCompositeVersion(manifest({ capabilityId, name }))
      }
    } finally {
      clock.mockRestore()
    }
    expect(listCompositeCapabilities({ limit: 100 }).map((row) => row.id)).toEqual(ids.slice(0, 100))
    expect(listCompositeCapabilities({ limit: 100, offset: 100 }).map((row) => row.id)).toEqual(ids.slice(100))
    expect(listCompositeCapabilities({ query: '%_' }).map((row) => row.id)).toEqual([ids[0]])
    expect(listCompositeCapabilities({ query: 'FLOW-127' }).map((row) => row.id)).toEqual([ids.at(-1)])
  })

  it('草稿保存和故障均不覆盖已发布的展示信息，纯草稿仍按 ID 获取但不进库', async () => {
    const initial = manifest()
    await publishCompositeVersion(initial)
    const draft = manifest({ name: '仅草稿可见' })
    await saveCompositeDraft(draft, 0)
    expect(getCompositeDraft(draft.capabilityId)?.manifest.name).toBe(draft.name)
    const visible = listCompositeCapabilities()
    expect(visible[0]?.name).toBe(initial.name)
    const unpublished = manifest({ capabilityId: 'draft-only', name: '未发布' })
    await saveCompositeDraft(unpublished, 0)
    expect(getCompositeDraft(unpublished.capabilityId)).not.toBeNull()
    expect(listCompositeCapabilities()).toEqual(visible)
    fixture.db.exec("CREATE TEMP TRIGGER reject_draft BEFORE INSERT ON composite_drafts BEGIN SELECT RAISE(ABORT, 'controlled-storage-failure'); END")
    await expect(saveCompositeDraft(manifest({ capabilityId: 'draft-write-failed' }), 0)).rejects.toThrow('controlled-storage-failure')
    expect(getCompositeCapability('draft-write-failed')).toBeNull()
    expect(listCompositeCapabilities()).toEqual(visible)
  })
})

describe('V2 published input baseline', () => {
  it('V04 rejects minor removal of a valid required default, atomically retains latest/draft; major succeeds', async () => {
    const original = manifest()
    const defaulted = {...original,inputs: original.inputs.map(input => ({...input,defaultValue:'原内容'}))}
    const first = await publishCompositeVersion(defaulted)
    const bindings=planCompositeInputBindings(first.record.manifest,new Map())
    expect(bindings.issues).toEqual([])
    expect(bindings.bindings.map(x=>x.value)).toEqual([{kind:'text',text:'原内容'}])
    const versions=fixture.db.prepare('SELECT * FROM composite_versions ORDER BY version').all()
    const next = {...original,version:'1.1'}
    await saveCompositeDraft(next)
    const beforeDraft = getCompositeDraft(original.capabilityId)
    await expect(publishCompositeVersion(next)).rejects.toMatchObject({code:'PUBLISH_INVALID',details:{issues:[expect.objectContaining({code:'MAJOR_VERSION_REQUIRED'})]}})
    expect(getCompositeDraft(original.capabilityId)).toEqual(beforeDraft)
    expect(getCompositeCapability(original.capabilityId)?.latestVersion).toBe('1.0')
    expect(getVerifiedCompositeVersion(original.capabilityId,'1.0')?.contentHash).toBe(first.record.contentHash)
    expect(getCompositeVersion(original.capabilityId,'1.1')).toBeNull()
    expect(fixture.db.prepare('SELECT * FROM composite_versions ORDER BY version').all()).toEqual(versions)
    expect((await publishCompositeVersion({...next,version:'2.0'})).created).toBe(true)
  })
  it('V01 healthy unchanged input baseline permits the identical compatible minor used with damaged controls', async()=>{
    const initial=manifest()
    await publishCompositeVersion(initial)
    expect((await publishCompositeVersion({...initial,version:'1.1'})).created).toBe(true)
    expect(getCompositeCapability(initial.capabilityId)?.latestVersion).toBe('1.1')
  })
  it.each(['absent','corrupt-digest','invalid-json'])('V04 damaged latest %s is not a fresh publication',async (mode) => {
    const initial=manifest()
    await publishCompositeVersion(initial)
    const target={...initial,version:'1.1'}
    await saveCompositeDraft(target)
    const draft=getCompositeDraft(initial.capabilityId)
    const sql = mode==='absent'?'DELETE FROM composite_versions': mode==='corrupt-digest'?"UPDATE composite_versions SET manifest=json_set(manifest,'$.name','tampered')":"UPDATE composite_versions SET manifest='['"
    fixture.db.exec(sql)
    const raw=()=>fixture.db.prepare('SELECT * FROM composite_versions ORDER BY version').all()
    const versions=raw()
    await expect(publishCompositeVersion(target)).rejects.toMatchObject({code:'STORAGE_INCONSISTENT'})
    expect(getCompositeCapability(initial.capabilityId)?.latestVersion).toBe('1.0')
    expect(raw()).toEqual(versions)
    expect(getCompositeVersion(initial.capabilityId,'1.1')).toBeNull()
    expect(getCompositeDraft(initial.capabilityId)).toEqual(draft)
  })
})
