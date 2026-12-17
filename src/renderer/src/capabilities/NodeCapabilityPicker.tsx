import { useLayoutEffect, useRef, useState } from 'react'
import type { SkillPackage } from '@shared/agent-flow/runtime-contracts'
import type { PiCapabilityScope, PiCapabilityBinding } from '@shared/pi-capabilities'
import { ModalShell } from '../components/ModalShell'
import { modalBtn } from '../components/modal-btn'
import { NumberStepper } from '../components/NumberStepper'
import { useConfirmStore } from '../stores/confirm'
import { CapabilityCenter } from './CapabilityCenter'
import { useCapabilityLibrary, CapabilityError, displayError } from './useCapabilityLibrary'
import {
  availableSkill,
  availableTool,
  checkSelection,
  emptyBinding,
  hasBindings,
  legacyChoices,
  sameGrant,
  sameSkill,
  sameTool,
  supportsLegacy,
  type Selection,
  type SkillPin,
  type ToolPin
} from './selection'

interface Props {
  scope: PiCapabilityScope
  title: string
  initial: Selection | null
  initialPage: 'picker' | 'manager'
  current: () => boolean
  onSave: (next: Selection) => void
  onClose: () => void
}

export function NodeCapabilityPicker({
  scope,
  title,
  initial,
  initialPage,
  current,
  onSave,
  onClose
}: Props): React.JSX.Element {
  const [base] = useState(initial)
  const [legacy, setLegacy] = useState(base?.legacy ?? { skills: [], maxSteps: 6 })
  const [binding, setBinding] = useState(base?.binding ?? emptyBinding())
  const [toolsTab, showTools] = useState(false)
  const [manager, setManager] = useState(initialPage === 'manager')
  const [filter, setFilter] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const valid = (): boolean => mounted.current && current()
  const library = useCapabilityLibrary(scope, valid)
  const { catalog, loading } = library
  if (initialPage === 'manager')
    return (
      <CapabilityCenter
        projectId={scope.projectId}
        library={library}
        onClose={onClose}
        canSelect={false}
      />
    )
  const count = legacy.skills.length + binding.skills.length
  const changed =
    !base ||
    !sameGrant(base.binding, binding) ||
    JSON.stringify(legacy) !== JSON.stringify(base.legacy)
  const blocker = checkSelection({ legacy, binding }, catalog)
  const missing = catalog && base && !sameGrant(catalog.binding, base.binding)
  const busy = loading || saving
  const previousGrant = !!(
    (catalog && hasBindings(catalog.binding)) ||
    (base && hasBindings(base.binding))
  )
  const match = (text: string): boolean => text.toLowerCase().includes(filter.toLowerCase().trim())
  const choices = legacyChoices(library.legacy, legacy.skills).filter((s) =>
    match(s.name + ' ' + s.version + ' ' + s.description)
  )
  const skills =
    catalog?.skills.filter(
      (s) => s.enabled && s.installed && match(s.name + ' ' + s.version + ' ' + s.description)
    ) ?? []
  const trusted = catalog?.skills.filter((s) => s.trusted && s.enabled) ?? []
  const tools = (catalog?.servers ?? [])
    .filter((s) => s.enabled)
    .flatMap((s) =>
      s.tools
        .filter((t) => match(s.name + ' ' + t.name + ' ' + t.description))
        .map((tool) => ({
          label: s.name + ' · ' + tool.name,
          description: s.endpoint + (tool.description ? ' · ' + tool.description : ''),
          pin: { serverId: s.serverId, name: tool.name, contentHash: tool.contentHash }
        }))
    )
  const allowSkill = (id: string): boolean =>
    count < 8 || [...binding.skills, ...legacy.skills].some((item) => item.id === id)
  const selectSkill = (pin: SkillPin, checked: boolean): void => {
    const rest = binding.skills.filter((s) => s.id !== pin.id)
    if (checked) setLegacy({ ...legacy, skills: legacy.skills.filter((s) => s.id !== pin.id) })
    setBinding({ ...binding, skills: checked ? [...rest, pin] : rest })
  }
  const selectLegacy = (item: SkillPackage, checked: boolean): void => {
    const rest = legacy.skills.filter((s) => s.id !== item.id)
    if (checked) setBinding({ ...binding, skills: binding.skills.filter((s) => s.id !== item.id) })
    setLegacy({ ...legacy, skills: checked ? [...rest, item] : rest })
  }
  const selectTool = (pin: ToolPin, checked: boolean): void => {
    const rest = binding.tools.filter((t) => t.name !== pin.name || t.serverId !== pin.serverId)
    setBinding({ ...binding, tools: checked ? [...rest, pin] : rest })
  }
  const save = async (next: PiCapabilityBinding): Promise<void> => {
    if (busy) return
    if (!valid()) {
      setError('节点内容已更新，请关闭后重新打开。')
      return
    }
    if (
      (!base || (!hasBindings(next) && previousGrant)) &&
      !(await useConfirmStore.getState().confirm({
        title: !base ? '替换无效配置' : '撤销节点授权',
        message: !base
          ? '原能力配置无法读取。将用当前选择替换原配置。'
          : '仅撤销当前节点的项目技能、按需安装和 MCP 工具授权。兼容技能保留当前选择。',
        danger: true,
        confirmText: !base ? '替换配置' : '撤销授权'
      }))
    )
      return
    if (!valid()) {
      setError('节点内容已更新，请关闭后重新打开。')
      return
    }
    setSaving(true)
    setError('')
    try {
      if (hasBindings(next) || previousGrant || !base) {
        const result = await library.request(
          hasBindings(next) ? { action: 'grant', binding: next } : { action: 'revoke' }
        )
        if (!sameGrant(result.binding, next))
          throw new CapabilityError('授权结果与选择不一致，请刷新后核对。')
      }
      if (!valid()) throw new CapabilityError('节点内容已更新，请关闭后重新核对授权。')
      onSave({ legacy, binding: next })
      onClose()
    } catch (err) {
      setError(displayError(err))
      setSaving(false)
    }
  }
  const dismiss = async (): Promise<void> => {
    if (saving) return
    if (
      changed &&
      base &&
      !(await useConfirmStore.getState().confirm({
        title: '放弃节点选择',
        message: '尚未应用的选择会丢失，能力中心已保存的更改不受影响。',
        danger: true,
        confirmText: '放弃选择'
      }))
    )
      return
    onClose()
  }
  const label = hasBindings(binding) ? '授权并应用' : previousGrant ? '撤销并应用' : '应用选择'
  return (
    <>
      <ModalShell
        title="节点能力"
        size="l"
        className="cap-dialog"
        closeDisabled={saving}
        onClose={() => void dismiss()}
        closeOnOverlay={!changed && !busy}
        closeOnEscape={!saving}
        headerActions={
          <button
            type="button"
            className="cap-small"
            disabled={busy}
            onClick={() => {
              setManager(true)
              setFilter('')
              setError('')
            }}
          >
            能力中心
          </button>
        }
        footerLeft={
          <div className="cap-footer-copy">
            <span role="status">
              {saving
                ? '正在应用节点授权…'
                : `已选 ${count} 个技能 · ${binding.tools.length} 个工具`}
            </span>
            {(blocker || error) && (
              <p role="alert" className="cap-error">
                {error || blocker}
              </p>
            )}
          </div>
        }
        footer={
          <>
            <button
              type="button"
              className={modalBtn('secondary')}
              disabled={saving}
              onClick={() => void dismiss()}
            >
              取消
            </button>
            <button
              type="button"
              className={modalBtn('primary')}
              disabled={busy || !!blocker || (!catalog && (!!previousGrant || !base))}
              onClick={() => void save(binding)}
            >
              {saving ? '正在保存…' : label}
            </button>
          </>
        }
      >
        <div className="cap-stack">
          <div className="cap-toolbar">
            <div className="cap-main">
              <h3 className="cap-heading">
                {title || (scope.kind === 'chat' ? 'AI 对话' : 'AI 处理')}
              </h3>
              <p className="cap-note">只授权当前节点使用所选版本。安装或启用请到能力中心。</p>
            </div>
            {previousGrant && (
              <button
                className="cap-small"
                type="button"
                disabled={
                  busy || !catalog || !!checkSelection({ legacy, binding: emptyBinding() }, catalog)
                }
                onClick={() => void save(emptyBinding())}
              >
                撤销节点授权
              </button>
            )}
          </div>
          <div className="cap-toolbar">
            <div className="cap-switch" role="group" aria-label="能力类型">
              <button
                type="button"
                aria-pressed={!toolsTab}
                onClick={() => {
                  showTools(false)
                  setFilter('')
                }}
              >
                技能 {count}/8
              </button>
              <button
                type="button"
                aria-pressed={toolsTab}
                onClick={() => {
                  showTools(true)
                  setFilter('')
                }}
              >
                MCP 工具 {binding.tools.length}/16
              </button>
            </div>
            <label className="modal-field cap-search">
              <input
                type="search"
                aria-label="搜索可用能力"
                placeholder={toolsTab ? '搜索服务或工具' : '搜索技能或版本'}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </label>
          </div>
          {loading && (
            <span role="status" className="cap-note">
              正在读取节点能力…
            </span>
          )}
          {!base && (
            <p className="cap-error" role="alert">
              原能力配置无效。关闭不会改动，应用前将请你确认替换。
            </p>
          )}
          {missing && (
            <p className="cap-error" role="alert">
              节点配置与本机授权不一致，请核对已选版本后重新授权。
            </p>
          )}
          {(library.piError || library.legacyError) && (
            <div className="cap-toolbar">
              <span role="alert" className="cap-error">
                {library.piError} {library.legacyError}
              </span>
              <button
                type="button"
                className="cap-small"
                disabled={busy}
                onClick={() => library.reload()}
              >
                重试加载
              </button>
            </div>
          )}
          {catalog && (
            <>
              {binding.skills
                .filter((s) => !availableSkill(s, catalog))
                .map((pin) => (
                  <label key={pin.contentHash} className="cap-choice">
                    <input
                      type="checkbox"
                      checked
                      disabled={busy}
                      onChange={() => selectSkill(pin, false)}
                    />
                    <span>
                      {pin.id} · {pin.version}
                      <small>该技能版本不可用，取消后可重新选择。</small>
                    </span>
                  </label>
                ))}
              {binding.tools
                .filter((t) => !availableTool(t, catalog))
                .map((pin) => (
                  <label key={pin.serverId + ':' + pin.name} className="cap-choice">
                    <input
                      type="checkbox"
                      checked
                      disabled={busy}
                      onChange={() => selectTool(pin, false)}
                    />
                    <span>
                      {pin.name}
                      <small>原工具不可用，取消后可重新选择。</small>
                    </span>
                  </label>
                ))}
            </>
          )}
          {!loading && (toolsTab ? !tools.length : !skills.length && !choices.length) && (
            <p className="cap-note">
              {filter.trim()
                ? '没有找到匹配的能力。'
                : toolsTab
                  ? '还没有可用工具。请在能力中心添加、测试并启用 MCP 服务。'
                  : '还没有可用技能。请在能力中心导入并启用技能。'}
            </p>
          )}
          <div className="cap-list">
            {!toolsTab &&
              skills.map(({ id, name, version, contentHash, description }) => {
                const pin = { id, version, contentHash }
                return (
                  <label className="cap-choice" key={contentHash}>
                    <input
                      type="checkbox"
                      disabled={busy || !allowSkill(id)}
                      aria-label={'项目技能 ' + name + ' · ' + version}
                      checked={binding.skills.some((s) => sameSkill(s, pin))}
                      onChange={(e) => selectSkill(pin, e.target.checked)}
                    />
                    <span>
                      <strong>
                        {name} · {version}
                      </strong>
                      <small>{description}</small>
                    </span>
                  </label>
                )
              })}
            {!toolsTab &&
              choices.map((s) => {
                const checked = legacy.skills.some(
                  (item) => item.id === s.id && item.version === s.version
                )
                const supported = supportsLegacy(s)
                return (
                  <label className="cap-choice" key={s.id + '@' + s.version}>
                    <input
                      type="checkbox"
                      aria-label={s.name + ' · ' + s.version}
                      disabled={busy || (!checked && (!supported || !allowSkill(s.id)))}
                      checked={checked}
                      onChange={(e) => selectLegacy(s, e.target.checked)}
                    />
                    <span>
                      <strong>
                        {s.name} · {s.version}
                      </strong>{' '}
                      <span className="cap-flag">兼容</span>
                      <small>{supported ? s.description : '缺少此技能必需的工具'}</small>
                    </span>
                  </label>
                )
              })}
            {toolsTab &&
              tools.map(({ label, description, pin }) => {
                const checked = binding.tools.some((t) => sameTool(t, pin))
                return (
                  <label key={pin.serverId + ':' + pin.name} className="cap-choice">
                    <input
                      type="checkbox"
                      disabled={busy || (!checked && binding.tools.length >= 16)}
                      aria-label={label}
                      checked={checked}
                      onChange={(e) => selectTool(pin, e.target.checked)}
                    />
                    <span>
                      <strong>{label}</strong>
                      <small>{description}</small>
                    </span>
                  </label>
                )
              })}
          </div>
          {!toolsTab && (
            <div className="cap-options">
              <label className="cap-choice">
                <input
                  type="checkbox"
                  disabled={busy || !catalog || (!binding.autoInstall && !trusted.length)}
                  checked={!!binding.autoInstall}
                  onChange={(e) => setBinding({ ...binding, autoInstall: e.target.checked })}
                />
                <span>
                  <strong>允许 Agent 按需安装核准技能</strong>
                  <small>
                    {trusted.length
                      ? '只允许本次授权清单中的版本；安装后仍需手动选择。'
                      : '先在能力中心核准并启用技能，才能授权按需安装。'}
                  </small>
                  {binding.autoInstall && (
                    <small>
                      本次清单：
                      {trusted.map((s) => s.name + ' · ' + s.version).join('、') || '无可用版本'}
                    </small>
                  )}
                </span>
              </label>
              <div className="cap-steps">
                最多执行步数
                <NumberStepper
                  min={1}
                  max={12}
                  step={1}
                  ariaLabel="最多执行步数"
                  value={String(legacy.maxSteps)}
                  disabled={busy}
                  onChange={(v) => {
                    const steps = v.trim() ? Number(v) : 6
                    if (Number.isInteger(steps))
                      setLegacy({ ...legacy, maxSteps: Math.min(12, Math.max(1, steps)) })
                  }}
                />
              </div>
            </div>
          )}
          {toolsTab && (
            <span className="cap-note">
              每次调用前需单独确认。工具将收到调用参数，请只选择当前任务必需的工具。
            </span>
          )}
        </div>
      </ModalShell>
      {manager && (
        <CapabilityCenter
          projectId={scope.projectId}
          library={library}
          onClose={() => setManager(false)}
          canSelect
        />
      )}
    </>
  )
}
