// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CapabilityCenter } from '@renderer/capabilities/CapabilityCenter'
import { FlowExpertPiCatalog } from '@renderer/capabilities/FlowExpertPiCatalog'
import type { CapabilityLibrary } from '@renderer/capabilities/useCapabilityLibrary'
import type { SkillCatalog, SkillCatalogEntry } from '@shared/skill-catalog'

const hash = (letter: string) => 'sha256:' + letter.repeat(64)
const flow: SkillCatalogEntry = {
  pin: { source: 'flow', id: 'shot', version: '1.0', contentHash: hash('a') },
  name: '分镜检查',
  installed: true,
  enabled: true,
  availability: 'ready',
  resourceCount: 1
}
const pi: SkillCatalogEntry = {
  ...flow,
  pin: { ...flow.pin, source: 'pi', contentHash: hash('b') }
}
const ready = (
  skills: SkillCatalogEntry[],
  total = skills.length,
  errors: SkillCatalog['errors'] = []
) => ({ ok: true, data: { skills, errors, total } }) as const
const projectSkill = {
  ...pi.pin,
  name: pi.name,
  description: '只读模板',
  resources: ['references/plan.md'],
  installed: true,
  enabled: true,
  trusted: false
}
const grant = { id: pi.pin.id, version: pi.pin.version, contentHash: pi.pin.contentHash }

describe('source-aware Skill catalog surfaces', () => {
  let root: Root
  let host: HTMLDivElement
  let listSkillCatalog: ReturnType<typeof vi.fn>
  let local: CapabilityLibrary
  const manageRequest = vi.fn()
  const legacyInstall = vi.fn()
  const close = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('React', React)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    listSkillCatalog = vi.fn(async () => ready([flow, pi]))
    vi.stubGlobal('api', { listSkillCatalog })
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    local = {
      catalog: { skills: [projectSkill], servers: [], binding: { skills: [], tools: [] } },
      legacy: [],
      loading: false,
      reload: vi.fn(),
      request: manageRequest,
      installLegacy: legacyInstall
    }
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  })

  const panel = (projectId = 'project') =>
    act(async () => {
      root.render(
        <CapabilityCenter projectId={projectId} library={local} onClose={close} canSelect={false} />
      )
    })
  const row = (source: 'flow' | 'pi'): HTMLElement =>
    document.querySelector(`[data-skill-source="${source}"]`)!
  const button = (title: string): HTMLButtonElement =>
    [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === title)!

  it('shows same-name/same-id entries independently without reading or granting another scope', async () => {
    await panel()
    expect(row('flow').textContent).toContain('Flow 技能')
    expect(row('pi').textContent).toContain('Pi 项目技能')
    expect(row('flow').textContent).toContain(hash('a'))
    expect(row('pi').textContent).toContain(hash('b'))
    expect(row('flow').textContent).toContain('两个来源存在同名或同标识')
    expect(row('pi').textContent).toContain('仅安装、启用不等于授权')
    expect(row('flow').querySelector('button')).toBeNull()
    expect(row('pi').querySelector('button')).not.toBeNull()
    expect(row('pi').textContent).not.toContain('本节点已授权')
    expect(manageRequest).not.toHaveBeenCalled()
    expect(legacyInstall).not.toHaveBeenCalled()

    local = { ...local, catalog: { ...local.catalog!, binding: { skills: [grant], tools: [] } } }
    await panel()
    expect(row('pi').textContent).toContain('本节点已授权此版本')
    expect(row('flow').textContent).not.toContain('本节点已授权')
  })

  it('does not show or operate stale Pi offers when the source reports corruption', async () => {
    local = { ...local, catalog: { ...local.catalog!, binding: { skills: [grant], tools: [] } } }
    listSkillCatalog.mockResolvedValue(
      ready([flow], 1, [{ source: 'pi', errorCode: 'SKILL_CATALOG_SOURCE_CORRUPT' }])
    )
    await panel()
    expect(row('flow')).not.toBeNull()
    expect(row('pi')).toBeNull()
    expect(document.body.textContent).toContain('版本或摘要无法校验')
    expect(manageRequest).not.toHaveBeenCalled()
  })

  it('loads another bounded page and rejects a changed directory without mixing results', async () => {
    local = { ...local, catalog: undefined }
    listSkillCatalog
      .mockResolvedValueOnce(ready([flow], 2))
      .mockResolvedValueOnce(ready([flow], 2))
      .mockResolvedValueOnce(ready([flow], 2))
      .mockResolvedValueOnce(ready([pi], 2))
    await panel()
    expect(document.body.textContent).toContain('1 / 2')
    await act(async () => button('加载更多技能').click())
    expect(row('pi')).toBeNull()
    expect(button('目录已变化，刷新后继续')).toBeTruthy()
    await act(async () => button('目录已变化，刷新后继续').click())
    await act(async () => button('加载更多技能').click())
    expect(row('pi').textContent).toContain(hash('b'))
    expect(row('pi').querySelector('button')).toBeNull()
    expect(listSkillCatalog.mock.calls.map(([input]) => input.offset)).toEqual([0, 1, 0, 1])
  })

  it('withholds old Pi rows and grants if a later catalog page reports source corruption', async () => {
    local = { ...local, catalog: { ...local.catalog!, binding: { skills: [grant], tools: [] } } }
    listSkillCatalog
      .mockResolvedValueOnce(ready([pi], 2))
      .mockResolvedValueOnce(
        ready([], 1, [{ source: 'pi', errorCode: 'SKILL_CATALOG_SOURCE_CORRUPT' }])
      )
    await panel()
    expect(row('pi').textContent).toContain('本节点已授权此版本')
    await act(async () => button('加载更多技能').click())
    expect(row('pi')).toBeNull()
    expect(document.body.textContent).toContain('版本或摘要无法校验')
    expect(manageRequest).not.toHaveBeenCalled()
  })

  it('never accepts a late catalog from a previously selected project', async () => {
    let previous!: (reply: ReturnType<typeof ready>) => void
    listSkillCatalog.mockImplementation(({ projectId }: { projectId: string }) =>
      projectId === 'first'
        ? new Promise((resolve) => {
            previous = resolve
          })
        : Promise.resolve(ready([flow]))
    )
    await panel('first')
    await panel('second')
    await act(async () => previous(ready([{ ...pi, name: '上个项目不能显示' }])))
    expect(document.body.textContent).not.toContain('上个项目不能显示')
    expect(row('flow')).not.toBeNull()
  })

  it('distinguishes pending, enabled and disabled in the professional Agent read-only disclosure', async () => {
    const pending: SkillCatalogEntry = { ...pi, availability: 'pending-install', installed: false }
    const disabled: SkillCatalogEntry = {
      ...pi,
      pin: { ...pi.pin, id: 'disabled', version: '2.0' },
      enabled: false,
      availability: 'disabled'
    }
    listSkillCatalog.mockResolvedValue(ready([flow, pending, disabled]))
    await act(async () => root.render(<FlowExpertPiCatalog projectId="project" />))
    expect(listSkillCatalog).not.toHaveBeenCalled()
    const disclosure = host.querySelector<HTMLDetailsElement>('[data-flow-pi-skills]')!
    await act(async () => {
      disclosure.open = true
      disclosure.dispatchEvent(new Event('toggle'))
    })
    const items = [...disclosure.querySelectorAll('[data-skill-source="pi"]')]
    expect(items).toHaveLength(2)
    expect(items[0].textContent).toContain('待安装')
    expect(items[0].textContent).toContain('已启用')
    expect(items[1].textContent).toContain('已安装')
    expect(items[1].textContent).toContain('已停用')
    expect(disclosure.textContent).toContain('Pi 项目目录，不在这里绑定')
    expect(disclosure.textContent).toContain('只有流程已经声明的固定 Pi 内容才可单独批准')
    expect(disclosure.querySelector('input,button')).toBeNull()
    expect(manageRequest).not.toHaveBeenCalled()
  })
})
