// 资源收藏星标专项测试：存储层、DB 迁移 v51（M51）、LocalAccessService 外部入口（CLI/MCP 共用服务层）。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { LocalAccessService } from '../src/main/agent-access/service'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import { closeDb, getDataDir, getDb } from '../src/main/store/db'
import {
  DB_SCHEMA_VERSION,
  migrateDatabase,
  type MigrationDatabase
} from '../src/main/store/db-migrations'
import * as library from '../src/main/store/library.repo'
import { LIBRARY_FAVORITES_CATEGORY_ID } from '../src/shared/library/types'

let directory: string
let service: LocalAccessService
const originalDirectory = process.env.CANVAS_DATA_DIR
const key = (): string => `${Date.now()}:${randomUUID()}`

function call(operationId: string, input: unknown = {}, idempotencyKey?: string) {
  return service.dispatch({
    apiVersion: 1,
    operationVersion: 1,
    operationId,
    input,
    requestId: randomUUID(),
    expectedDataStoreId: service.dataStoreId,
    ...(idempotencyKey ? { idempotencyKey } : {})
  })
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'canvas-library-favorite-test-'))
  process.env.CANVAS_DATA_DIR = directory
  setGatewayEventSink(null)
  service = new LocalAccessService({
    instanceId: randomUUID(),
    appVersion: 'test',
    exportDirectory: join(getDataDir(), 'agent-exports'),
    activeProjectId: () => null
  })
})

afterEach(() => {
  closeDb()
  setGatewayEventSink(null)
  process.env.CANVAS_DATA_DIR = originalDirectory
  if (originalDirectory === undefined) delete process.env.CANVAS_DATA_DIR
  if (
    resolve(directory, '..') !== resolve(tmpdir()) ||
    !basename(directory).startsWith('canvas-library-favorite-test-')
  )
    throw new Error('FAVORITE_TEST_CLEANUP_OUTSIDE_ISOLATION')
  rmSync(directory, { recursive: true, force: true })
})

async function createTextResource(
  title: string
): Promise<{ id: string; revisionNumber: number; updatedAt: number }> {
  const result = await call(
    'library.resource.create',
    {
      title,
      formPreset: 'prompt',
      components: [{ role: '提示词', valueType: 'text', text: `${title} 的测试正文` }]
    },
    key()
  )
  expect(result.status).toBe('completed')
  const data = result.data as { resourceId: string; revisionNumber: number; updatedAt: number }
  return { id: data.resourceId, revisionNumber: data.revisionNumber, updatedAt: data.updatedAt }
}

describe('数据库迁移 v51（M51）：library_resources.favorite_at', () => {
  it('新库迁移包含 favorite_at 列与索引，既有行默认 NULL=未收藏', () => {
    const sqlite = new DatabaseSync(':memory:')
    const adapter: MigrationDatabase = {
      exec: (sql) => sqlite.exec(sql),
      pragma: (statement, options) =>
        options?.simple
          ? Number(
              (sqlite.prepare(`PRAGMA ${statement}`).get() as { user_version: number }).user_version
            )
          : sqlite.exec(`PRAGMA ${statement}`)
    }
    expect(DB_SCHEMA_VERSION).toBe(51)
    expect(migrateDatabase(adapter)).toBe(0)
    expect(Number(adapter.pragma('user_version', { simple: true }))).toBe(51)

    const columns = sqlite.prepare('PRAGMA table_info(library_resources)').all() as Array<{
      name: string
      dflt_value: unknown
    }>
    const favCol = columns.find((c) => c.name === 'favorite_at')
    expect(favCol).toBeDefined()
    expect(favCol?.dflt_value ?? null).toBeNull()
    // M50（并行 last_operated_at）与 M51（favorite_at）必须同时生效，不允许两个不同 M50 互吞。
    const projectCols = sqlite.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>
    expect(projectCols.some((c) => c.name === 'last_operated_at')).toBe(true)

    sqlite.exec(
      "INSERT INTO library_resources (id, form_preset, title, latest_revision_id, created_at, updated_at) VALUES ('r-default', 'prompt', '默认未收藏', 'rev-1', 1, 2)"
    )
    const row = sqlite.prepare("SELECT favorite_at FROM library_resources WHERE id = 'r-default'").get() as {
      favorite_at: number | null
    }
    expect(row.favorite_at).toBeNull()
    sqlite.close()
  })
})

describe('资源收藏星标：服务级外部入口可达、同源持久化与非法拒绝', () => {
  it('favorite 设置/取消与 GUI repo 同源，支持 favoriteOnly 与 categoryId=favorites 过滤，不改修订与排序时间', async () => {
    const a = await createTextResource('收藏候选-甲')
    const b = await createTextResource('收藏候选-乙')

    const initialList = await call('library.resource.list', { query: '收藏候选' })
    expect(initialList.status).toBe('completed')
    expect(
      (initialList.data as { items: Array<{ isFavorite: boolean }> }).items.every(
        (item) => item.isFavorite === false
      )
    ).toBe(true)

    const favA = await call('library.resource.favorite', { resourceId: a.id, favorite: true }, key())
    expect(favA.status).toBe('completed')
    expect(favA.data).toMatchObject({
      id: a.id,
      resourceId: a.id,
      isFavorite: true,
      revisionNumber: a.revisionNumber
    })
    expect((favA.data as { updatedAt: number }).updatedAt).toBe(a.updatedAt)

    // 幂等目标状态：再次设置 true 仍然成功且保持收藏
    const favARepeat = await call('library.resource.favorite', { resourceId: a.id, favorite: true }, key())
    expect(favARepeat.status).toBe('completed')
    expect((favARepeat.data as { isFavorite: boolean }).isFavorite).toBe(true)

    // 幂等键重放返回同一回执，不产生额外副作用
    const replayKey = key()
    const replay1 = await call('library.resource.favorite', { resourceId: b.id, favorite: true }, replayKey)
    const replay2 = await call('library.resource.favorite', { resourceId: b.id, favorite: true }, replayKey)
    expect(replay1.status).toBe('completed')
    expect(replay2.status).toBe('completed')
    expect((replay2.data as { isFavorite: boolean }).isFavorite).toBe(true)

    // favoriteOnly=true 与 categoryId='favorites' 都能查回同一集合
    const byFlag = await call('library.resource.list', { favoriteOnly: true, limit: 100 })
    const byCategory = await call(
      'library.resource.list',
      { categoryId: LIBRARY_FAVORITES_CATEGORY_ID, limit: 100 }
    )
    const idsOfFlag = (byFlag.data as { items: Array<{ id: string }> }).items.map((i) => i.id).sort()
    const idsOfCategory = (byCategory.data as { items: Array<{ id: string }> }).items
      .map((i) => i.id)
      .sort()
    expect(idsOfFlag).toEqual([a.id, b.id].sort())
    expect(idsOfCategory).toEqual(idsOfFlag)

    // 与关键词叠加过滤
    const filtered = await call('library.resource.list', { favoriteOnly: true, query: '收藏候选-甲' })
    expect((filtered.data as { items: Array<{ id: string }> }).items.map((i) => i.id)).toEqual([a.id])

    // GUI repo 直接读取同一事实
    expect(library.getResourceDetail(a.id)?.isFavorite).toBe(true)
    expect(library.searchResources({ favoriteOnly: true }).items.length).toBe(2)

    // 取消收藏后立即从收藏筛选消失，普通列表仍可见
    const unfav = await call('library.resource.favorite', { resourceId: a.id, favorite: false }, key())
    expect(unfav.status).toBe('completed')
    expect((unfav.data as { isFavorite: boolean }).isFavorite).toBe(false)
    const afterUnfav = await call('library.resource.list', { favoriteOnly: true })
    expect((afterUnfav.data as { items: Array<{ id: string }> }).items.map((i) => i.id)).toEqual([b.id])
  })

  it('收藏持久化跨数据库重开保留；「我的收藏」不可作为分类删除；非法前置拒绝且不改动原状态', async () => {
    const item = await createTextResource('持久化收藏-重启验证')
    const fav = await call('library.resource.favorite', { resourceId: item.id, favorite: true }, key())
    expect(fav.status).toBe('completed')

    closeDb()
    expect(library.getResourceDetail(item.id)?.isFavorite).toBe(true)
    expect(library.searchResources({ categoryId: LIBRARY_FAVORITES_CATEGORY_ID }).items.map((i) => i.id)).toEqual([
      item.id
    ])

    const categories = await call('library.category.list', {})
    expect(categories.status).toBe('completed')
    const cats = (categories.data as { categories: Array<{ categoryId: string }> }).categories
    expect(cats.some((c) => c.categoryId === LIBRARY_FAVORITES_CATEGORY_ID)).toBe(false)

    const deleteVirtual = await call(
      'library.category.delete',
      { categoryId: LIBRARY_FAVORITES_CATEGORY_ID, expectedVersion: 1 },
      key()
    )
    expect(deleteVirtual.status).toBe('failed')
    expect(library.getResourceDetail(item.id)?.isFavorite).toBe(true)

    const badType = await call('library.resource.favorite', { resourceId: item.id, favorite: 'yes' }, key())
    expect(badType.status).toBe('failed')
    expect(badType.error?.code).toBe('INVALID_INPUT')
    expect(library.getResourceDetail(item.id)?.isFavorite).toBe(true)

    const noKey = await call('library.resource.favorite', { resourceId: item.id, favorite: false })
    expect(noKey.status).toBe('failed')
    expect(noKey.error?.code).toBe('IDEMPOTENCY_REQUIRED')
    expect(library.getResourceDetail(item.id)?.isFavorite).toBe(true)

    const missing = await call(
      'library.resource.favorite',
      { resourceId: 'nonexistent-resource-id', favorite: true },
      key()
    )
    expect(missing.status).toBe('failed')
    expect(missing.error?.code).toBe('NOT_FOUND')
  })
})
