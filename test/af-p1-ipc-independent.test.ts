import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '../src/shared/contracts'
import { SkillCatalogSchema } from '../src/shared/skill-catalog'
import { registerSkillLibraryIpc } from '../src/main/ipc/skill-library.ipc'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { FlowSkillStore } from '../src/main/agent-flow/skill-store'
import { PiCapabilityStore } from '../src/main/pi-capabilities/store'
import {
  publishSkillCatalogAccess,
  runSkillCatalogAccess
} from '../src/main/agent-access/skill-catalog-ops'

type Handler = (
  event: unknown,
  raw?: unknown
) => { ok: boolean; data?: unknown; error?: { code: string } }
const callbacks = vi.hoisted(() => ({
  db: null as Database.Database | null,
  handlers: new Map<string, Handler>()
}))
vi.mock('electron', async (original) => ({
  ...(await original<typeof import('electron')>()),
  ipcMain: { handle: (name: string, handler: Handler) => callbacks.handlers.set(name, handler) }
}))
vi.mock('../src/main/store/db', async (original) => ({
  ...(await original<typeof import('../src/main/store/db')>()),
  getDb: () => {
    if (!callbacks.db) throw new Error('test must bind its isolated DB')
    return callbacks.db
  }
}))
afterEach(() => {
  callbacks.db?.close()
  callbacks.db = null
  callbacks.handlers.clear()
  publishSkillCatalogAccess(undefined)
  vi.unstubAllGlobals()
})

const A = 'qa-p1-ipc-alpha'
const B = 'qa-p1-ipc-beta'
const C = 'qa-p1-ipc-inactive'

function fixture() {
  callbacks.db = new Database(':memory:')
  migrateDatabase(callbacks.db)
  const db = callbacks.db
  const flow = new FlowSkillStore(db)
  const pi = new PiCapabilityStore(db)
  for (const id of [A, B, C])
    db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)').run(id, id)
  const make = (id: string, version: string) => ({
    schemaVersion: 1 as const,
    id,
    version,
    name: '仅元数据',
    description: '本地合成',
    instructions: 'QA-SENSITIVE-BODY',
    requiredTools: [],
    resources: { 'example.md': 'QA-SENSITIVE-DOC' }
  })
  flow.import(make('sample', '1'))
  pi.install(A, make('sample', '1'), false)
  pi.changeSkill(A, { id: 'sample', version: '1' }, true)
  pi.install(B, make('sample', '2'), false)
  pi.changeSkill(B, { id: 'sample', version: '2' }, true)
  pi.install(C, make('closed-only', '1'), false)
  const mainFrame = { fixture: 'main' }
  const client = { mainFrame }
  const active = new Set([A, B])
  let windowClosed = false
  const window = {
    webContents: client,
    isDestroyed: () => windowClosed
  } as unknown as import('electron').BrowserWindow
  registerSkillLibraryIpc(
    () => window,
    (id) => active.has(id)
  )
  const saved = db.serialize()
  db.pragma('query_only = ON')
  const fetch = vi.fn(() => {
    throw new Error('network disabled by acceptance fixture')
  })
  vi.stubGlobal('fetch', fetch)
  const read = callbacks.handlers.get(IPC.skillLibrary.catalog)
  if (!read) throw new Error('missing catalog IPC registration')
  const invoke = (input: unknown, sender: unknown = client, frame: unknown = mainFrame) =>
    read({ sender, senderFrame: frame }, input)
  return {
    db,
    invoke,
    client,
    mainFrame,
    active,
    fetch,
    close: () => {
      windowClosed = true
    },
    verifyReadOnly: () => {
      expect(db.serialize().equals(saved)).toBe(true)
      expect(fetch).not.toHaveBeenCalled()
    }
  }
}

describe('P1 project-scoped catalogue IPC and local access parity', () => {
  it('authorized top-level IPC and the active local operation return the same exact page with no DB mutations', () => {
    const f = fixture()
    const input = { projectId: A, limit: 1, offset: 1 }
    const ipc = f.invoke(input)
    expect(ipc.ok).toBe(true)
    const decoded = SkillCatalogSchema.parse(ipc.data)
    const external = runSkillCatalogAccess(input, A)
    expect(decoded).toEqual(external)
    expect(decoded).toMatchObject({
      total: 2,
      skills: [
        expect.objectContaining({
          pin: expect.objectContaining({ source: 'pi', id: 'sample', version: '1' })
        })
      ],
      errors: []
    })
    const other = SkillCatalogSchema.parse(f.invoke({ projectId: B }).data)
    expect(other.skills).toContainEqual(
      expect.objectContaining({
        pin: expect.objectContaining({ source: 'pi', id: 'sample', version: '2' })
      })
    )
    expect(JSON.stringify([decoded, other])).not.toMatch(/QA-SENSITIVE|authorized|grant/)
    f.verifyReadOnly()
  })

  it('rejects wrong sender, child frame, closed project, wrong active local project and unknown authority fields', () => {
    const f = fixture()
    const deny = (reply: ReturnType<typeof f.invoke>, code: string) => {
      expect(reply).toMatchObject({ ok: false, error: { code } })
      expect(reply).not.toHaveProperty('data')
    }
    deny(f.invoke({ projectId: A }, { mainFrame: f.mainFrame }), 'SKILL_CATALOG_SENDER_REJECTED')
    deny(
      f.invoke({ projectId: A }, f.client, { fixture: 'child' }),
      'SKILL_CATALOG_SENDER_REJECTED'
    )
    deny(f.invoke({ projectId: C }), 'SKILL_CATALOG_PROJECT_INACTIVE')
    deny(f.invoke({ projectId: A, authorized: true }), 'SKILL_CATALOG_INVALID')
    deny(f.invoke({ projectId: A, limit: 1001 }), 'SKILL_CATALOG_INVALID')
    deny(f.invoke({ projectId: A, offset: -1 }), 'SKILL_CATALOG_INVALID')
    expect(() => runSkillCatalogAccess({ projectId: A }, B)).toThrow(
      expect.objectContaining({
        code: 'SKILL_CATALOG_PROJECT_INACTIVE'
      })
    )
    expect(() => runSkillCatalogAccess({ projectId: B, source: 'pi' }, B)).toThrow(
      expect.objectContaining({
        code: 'SKILL_CATALOG_INVALID'
      })
    )
    f.active.delete(A)
    deny(f.invoke({ projectId: A }), 'SKILL_CATALOG_PROJECT_INACTIVE')
    expect(() => runSkillCatalogAccess({ projectId: A }, A)).toThrow(
      expect.objectContaining({
        code: 'SKILL_CATALOG_PROJECT_INACTIVE'
      })
    )
    f.close()
    deny(f.invoke({ projectId: B }), 'SKILL_CATALOG_SENDER_REJECTED')
    f.verifyReadOnly()
  })
})
