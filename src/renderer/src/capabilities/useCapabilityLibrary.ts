import { useCallback, useEffect, useRef, useState } from 'react'
import type { FixedSkill, SkillPackage } from '@shared/agent-flow/runtime-contracts'
import type { PiCapabilityCatalog, PiCapabilityScope } from '@shared/pi-capabilities'
import type { CapabilityAction } from './selection'

/** Do not render thrown IPC payloads that might include user data or credentials. */
export class CapabilityError extends Error {}

// A newly placed node is persisted by the canvas debounce. Only this
// specific response permits a short sequence of read-only catalog retries.
const SAVE_RETRY_MS = [450, 900, 1500]

export function displayError(error: unknown): string {
  return error instanceof CapabilityError ? error.message : '未能确认操作结果，请刷新后核对。'
}
interface LibraryState {
  catalog?: PiCapabilityCatalog
  legacy: FixedSkill[]
  piError?: string
  legacyError?: string
}
export interface CapabilityLibrary extends LibraryState {
  loading: boolean
  reload: () => void
  request: (action: CapabilityAction) => Promise<PiCapabilityCatalog>
  installLegacy: (skill: SkillPackage) => Promise<void>
}
export function useCapabilityLibrary(
  scope: PiCapabilityScope,
  current: () => boolean
): CapabilityLibrary {
  const { projectId, nodeId, kind } = scope
  const [state, setState] = useState<LibraryState>({ legacy: [] })
  const [loading, setLoading] = useState(true)
  const [serial, refresh] = useState(0)
  const busy = useRef(false)
  const mutation = useRef(0)
  useEffect(() => {
    let active = true
    let retries = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const scheduleRetry = (): void => {
      if (!active || retries >= SAVE_RETRY_MS.length) return
      timer = setTimeout(() => void load(true), SAVE_RETRY_MS[retries++])
    }
    const load = async (retry = false): Promise<void> => {
      if (!active) return
      if (retry && busy.current) {
        scheduleRetry()
        return
      }
      const generation = mutation.current
      const [pi, legacy] = await Promise.allSettled([
        Promise.resolve().then(() =>
          window.api.piCapabilities({ projectId, nodeId, kind, action: 'list' })
        ),
        Promise.resolve().then(() => window.api.listSkills())
      ])
      if (!active) return
      if (retry && (busy.current || mutation.current !== generation)) {
        scheduleRetry()
        return
      }
      const waitingForSave =
        pi.status === 'fulfilled' && !pi.value.ok && pi.value.error.code === 'PI_PROJECT_INACTIVE'
      setState({
        ...(pi.status === 'fulfilled' && pi.value.ok
          ? { catalog: pi.value.data }
          : {
              piError: waitingForSave
                ? retries < SAVE_RETRY_MS.length
                  ? '节点尚未保存。画布保存后会自动校验，也可以手动刷新。'
                  : '节点尚未保存，请等待画布保存完成后手动刷新。'
                : '无法读取项目能力，请刷新或检查桌面连接。'
            }),
        ...(legacy.status === 'fulfilled' && legacy.value.ok
          ? { legacy: legacy.value.data }
          : { legacy: [], legacyError: '未能读取兼容技能库，已绑定的技能仍保留。' })
      })
      setLoading(false)
      if (waitingForSave) scheduleRetry()
    }
    void load()
    return () => {
      active = false
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [projectId, nodeId, kind, serial])
  const reload = useCallback(() => {
    if (busy.current) return
    setLoading(true)
    refresh((n) => n + 1)
  }, [])
  const assertCurrent = (): void => {
    if (!current()) throw new CapabilityError('项目或节点已切换，请重新打开能力设置。')
  }
  const begin = (): void => {
    assertCurrent()
    if (busy.current || loading) throw new CapabilityError('请等待当前操作完成。')
    busy.current = true
    mutation.current++
  }
  const request = async (action: CapabilityAction): Promise<PiCapabilityCatalog> => {
    begin()
    try {
      const reply = await window.api.piCapabilities({ ...action, projectId, nodeId, kind })
      assertCurrent()
      if (!reply.ok) throw new CapabilityError(reply.error.message)
      setState((old) => ({ ...old, catalog: reply.data, piError: undefined }))
      return reply.data
    } finally {
      busy.current = false
    }
  }
  const installLegacy = async (skill: SkillPackage): Promise<void> => {
    begin()
    try {
      const reply = await window.api.installSkill(skill)
      assertCurrent()
      if (!reply.ok) throw new CapabilityError(reply.error.message)
      setState((old) => ({
        ...old,
        legacy: [
          ...old.legacy.filter((item) => item.id !== skill.id || item.version !== skill.version),
          reply.data
        ]
      }))
    } finally {
      busy.current = false
    }
  }
  return { ...state, loading, reload, request, installLegacy }
}
