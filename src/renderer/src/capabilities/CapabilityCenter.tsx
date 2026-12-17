import { useRef, useState } from 'react'
import { Icon } from '../components/Icon'
import { ModalShell } from '../components/ModalShell'
import { modalBtn } from '../components/modal-btn'
import { useConfirmStore } from '../stores/confirm'
import type { SkillCatalogEntry } from '@shared/skill-catalog'
import { SourceSkillRow } from './SourceSkillRow'
import {
  SKILL_SOURCE_LABELS,
  skillCatalogKey,
  skillCatalogSourceConflicts
} from './skill-catalog-presentation'
import { useSkillCatalog } from './useSkillCatalog'
import { SkillInstallDialog, ServerDialog } from './CapabilityDialogs'
import { displayError, type CapabilityLibrary } from './useCapabilityLibrary'
import {
  previewSelection,
  readableUploadError,
  type CapabilityAction,
  type SkillPreview
} from './selection'

const EXAMPLE =
  '---\nname: 分镜检查\ndescription: 检查分镜完整性\nversion: 1.0.0\n---\n逐镜核对角色、景别和动作，列出遗漏项。'
function SkillGuide(): React.JSX.Element {
  const [status, setStatus] = useState('')
  const text = useRef<HTMLDivElement>(null)
  const copy = async (content: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(content)
      setStatus('已复制')
    } catch {
      setStatus('请手动选择并复制')
    }
  }
  return (
    <details className="cap-guide">
      <summary>技能格式与校验说明</summary>
      <div ref={text}>
        <p>
          选择单个 .md 或 .json 内容技能包，或包含 SKILL.md 的目录。整包不超过 128 KiB，正文不超过
          32,768 字符。不支持 ZIP 和可执行脚本。
        </p>
        <p>
          参考文件可放在根部、references/ 或 assets/ 下，最多 32 个，支持
          .md、.txt、.csv、.json。兼容导入仅支持根部最多 16 个 .md 参考。
        </p>
        <p>
          元数据可省略。可用 name、description、version；支持块描述及
          metadata.version，不执行脚本或工具声明。修改内容请更新版本。
        </p>
        <pre className="cap-source">{EXAMPLE}</pre>
      </div>
      <div className="cap-actions">
        <button className="cap-small" type="button" onClick={() => void copy(EXAMPLE)}>
          复制示例
        </button>
        <button
          className="cap-small"
          type="button"
          onClick={() => void copy(text.current?.innerText ?? EXAMPLE)}
        >
          复制说明
        </button>
        <span role="status">{status}</span>
      </div>
    </details>
  )
}

export function CapabilityCenter({
  projectId,
  library,
  onClose,
  canSelect
}: {
  projectId: string
  library: CapabilityLibrary
  onClose: () => void
  canSelect: boolean
}): React.JSX.Element {
  const [servers, setServers] = useState(false)
  const [addingServer, setAddingServer] = useState(false)
  const [preview, setPreview] = useState<SkillPreview>()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [actionKey, setActionKey] = useState('')
  const [filter, setFilter] = useState('')
  const [catalogRevision, setCatalogRevision] = useState(0)
  const {
    read: inventory,
    loadingMore,
    loadMore
  } = useSkillCatalog(projectId, !servers, catalogRevision)
  const refreshInventory = (): void => setCatalogRevision((n) => n + 1)
  const fileInput = useRef<HTMLInputElement>(null)
  const dirInput = useRef<HTMLInputElement>(null)
  const catalog = library.catalog
  const busy = !!actionKey || library.loading
  const clear = (): void => {
    setNotice('')
    setError('')
  }
  const finish = (message?: string): void => {
    setPreview(undefined)
    setAddingServer(false)
    if (message) {
      clear()
      setFilter('')
      setNotice(message)
      refreshInventory()
    }
  }
  const read = async (list: File[], folder: boolean): Promise<void> => {
    if (!list.length || busy) return
    clear()
    setActionKey('read')
    try {
      const selection = await previewSelection(list, folder)
      setPreview(selection)
    } catch (error) {
      setError(readableUploadError(error))
    } finally {
      setActionKey('')
    }
  }
  const act = async (action: CapabilityAction, message: string, name: string): Promise<void> => {
    if (busy) return
    const remove = action.action === 'remove-server' || action.action === 'remove-skill'
    const stop =
      (action.action === 'enable-server' || action.action === 'enable-skill') && !action.enabled
    if (
      (stop || remove) &&
      !(await useConfirmStore.getState().confirm({
        title: remove ? '移除项目能力' : '停用项目能力',
        danger: true,
        message:
          '「' +
          name +
          '」将不再可用。使用它的节点需要重新选择并授权。' +
          (remove ? '移除后需重新添加。' : ''),
        confirmText: remove ? '移除能力' : '停用能力'
      }))
    )
      return
    clear()
    setActionKey(action.action + ('serverId' in action ? action.serverId : name))
    try {
      const next = await library.request(action)
      if (action.action === 'test-server') {
        const server = next.servers.find((s) => s.serverId === action.serverId)
        setNotice(
          '测试成功，发现 ' +
            (server?.tools.length ?? 0) +
            ' 个工具。' +
            (server?.enabled ? '' : '启用后可在节点选择。')
        )
      } else {
        setNotice(message)
        if ('id' in action) refreshInventory()
      }
    } catch (err) {
      setError(displayError(err))
      if (action.action === 'test-server') library.reload()
    } finally {
      setActionKey('')
    }
  }
  const feedback = error || library.piError
  const status = library.loading
    ? '正在读取项目能力…'
    : actionKey === 'read'
      ? '正在检查文件…'
      : actionKey.startsWith('test-server')
        ? '正在测试连接…'
        : actionKey
          ? '正在处理…'
          : notice
  const query = filter.trim().toLowerCase()
  // Use the current node-scoped Pi response for management actions. The unified
  // inventory is read-only and may lag a pending enable/remove response.
  const piSourceError =
    inventory.kind === 'ready' && inventory.catalog.errors.some((error) => error.source === 'pi')
  const canManagePi =
    inventory.kind === 'legacy-host' || (inventory.kind === 'ready' && !piSourceError)
  const managedPi = new Map(
    (canManagePi ? (catalog?.skills ?? []) : []).map((skill) => [
      skillCatalogKey({
        source: 'pi',
        id: skill.id,
        version: skill.version,
        contentHash: skill.contentHash
      }),
      skill
    ])
  )
  const skillRows: SkillCatalogEntry[] = [
    ...(inventory.kind === 'ready'
      ? inventory.catalog.skills.filter(
          (skill) => skill.pin.source === 'flow' || !catalog || piSourceError
        )
      : []),
    ...Array.from(managedPi.values(), (skill): SkillCatalogEntry => ({
      pin: { source: 'pi', id: skill.id, version: skill.version, contentHash: skill.contentHash },
      name: skill.name,
      installed: skill.installed,
      enabled: skill.enabled,
      availability: !skill.installed ? 'pending-install' : skill.enabled ? 'ready' : 'disabled',
      resourceCount: skill.resources.length
    }))
  ]
  const collisions = skillCatalogSourceConflicts(skillRows)
  const hasMore =
    inventory.kind === 'ready' && inventory.catalog.skills.length < inventory.catalog.total
  const skills = skillRows.filter(({ pin, name }) => {
    const managed = managedPi.get(skillCatalogKey(pin))
    return [name, pin.id, pin.version, SKILL_SOURCE_LABELS[pin.source], managed?.description ?? '']
      .join(' ')
      .toLowerCase()
      .includes(query)
  })
  const connections =
    catalog?.servers.filter((s) =>
      (s.name + ' ' + s.endpoint + ' ' + s.tools.map((t) => t.name).join(' '))
        .toLowerCase()
        .includes(query)
    ) ?? []
  return (
    <>
      <ModalShell
        title="能力中心"
        size="l"
        className="cap-dialog"
        closeDisabled={!!actionKey}
        onClose={() => {
          if (!actionKey) onClose()
        }}
        closeOnEscape={!actionKey}
        closeOnOverlay={!actionKey}
        headerActions={
          <button
            type="button"
            className="cap-icon"
            aria-label="刷新能力中心"
            title="刷新能力中心"
            disabled={busy}
            onClick={() => {
              clear()
              library.reload()
              refreshInventory()
            }}
          >
            <Icon name="refresh" size={16} />
          </button>
        }
        footerLeft={
          feedback ? (
            <p className="cap-error" role="alert">
              {feedback}
            </p>
          ) : (
            <p className="cap-note" role="status">
              {status || '安装和启用不会自动授权节点。'}
            </p>
          )
        }
        footer={
          <button type="button" className={modalBtn('primary')} disabled={busy} onClick={onClose}>
            {canSelect ? '返回节点选择' : '完成管理'}
          </button>
        }
      >
        <div className="cap-stack">
          <div className="cap-toolbar">
            <div role="group" aria-label="管理类型" className="cap-switch">
              <button
                type="button"
                aria-pressed={!servers}
                disabled={busy}
                onClick={() => {
                  clear()
                  setServers(false)
                  setFilter('')
                }}
              >
                技能包
              </button>
              <button
                type="button"
                aria-pressed={servers}
                disabled={busy}
                onClick={() => {
                  clear()
                  setServers(true)
                  setFilter('')
                }}
              >
                MCP 服务
              </button>
            </div>
            <div className="cap-actions">
              {servers ? (
                <button
                  type="button"
                  className="cap-small"
                  disabled={busy || !catalog}
                  onClick={() => {
                    clear()
                    setAddingServer(true)
                  }}
                >
                  添加 MCP 服务
                </button>
              ) : (
                <>
                  <input
                    ref={fileInput}
                    type="file"
                    accept=".md,.json"
                    aria-label="上传技能文件"
                    hidden
                    onChange={(event) => {
                      const files = Array.from(event.currentTarget.files ?? [])
                      event.currentTarget.value = ''
                      void read(files, false)
                    }}
                  />
                  <input
                    ref={(el) => {
                      dirInput.current = el
                      el?.setAttribute('webkitdirectory', '')
                    }}
                    type="file"
                    multiple
                    aria-label="上传技能目录"
                    hidden
                    onChange={(event) => {
                      // FileList is live. Copy the selected files before clearing the input.
                      const files = Array.from(event.currentTarget.files ?? [])
                      event.currentTarget.value = ''
                      void read(files, true)
                    }}
                  />
                  <button
                    type="button"
                    className="cap-small"
                    disabled={busy}
                    onClick={() => fileInput.current?.click()}
                  >
                    导入文件
                  </button>
                  <button
                    type="button"
                    className="cap-small"
                    disabled={busy}
                    onClick={() => {
                      dirInput.current?.click()
                    }}
                  >
                    导入目录
                  </button>
                </>
              )}
            </div>
          </div>
          <label className="modal-field">
            <input
              type="search"
              placeholder={servers ? '搜索服务或工具' : '搜索技能名称、来源、标识或版本'}
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              aria-label="搜索项目能力"
            />
          </label>
          {!busy && servers && catalog && connections.length === 0 && (
            <p className="cap-note">{query ? '没有匹配的结果。' : '本项目还没有 MCP 服务。'}</p>
          )}
          {!servers && (
            <>
              <p className="cap-note">
                两种来源拥有各自的版本和授权。这里安装或启用技能，不会把它自动加到任何节点或流程。
              </p>
              {inventory.kind === 'loading' && (
                <p className="cap-note" role="status">
                  正在核对技能来源和版本…
                </p>
              )}
              {inventory.kind === 'unavailable' && (
                <p className="cap-error" role="alert">
                  未能核对技能目录。请保存项目或刷新，不使用先前的技能状态。
                </p>
              )}
              {inventory.kind === 'legacy-host' && (
                <p className="cap-note" role="status">
                  当前宿主没有统一目录，仅显示其已返回的 Pi 节点管理项。
                </p>
              )}
              {inventory.kind === 'ready' &&
                inventory.catalog.errors.map(({ source, errorCode }) => (
                  <p className="cap-error" role="alert" key={source}>
                    {SKILL_SOURCE_LABELS[source]}：
                    {errorCode === 'SKILL_CATALOG_SOURCE_CORRUPT'
                      ? '部分记录版本或摘要无法校验，只显示已核对记录。'
                      : '来源暂时不可用，请刷新后核对。'}
                  </p>
                ))}
              {inventory.kind === 'ready' &&
                inventory.catalog.errors.length === 0 &&
                !hasMore &&
                skills.length === 0 && (
                  <p className="cap-note">
                    {query ? '没有匹配的技能。' : '尚无技能。可从这里导入已审核的技能文件。'}
                  </p>
                )}
              <div className="cap-list">
                {skills.map((entry) => {
                  const key = skillCatalogKey(entry.pin)
                  const skill = managedPi.get(key)
                  const hasNodeGrant =
                    Boolean(skill) &&
                    catalog?.binding.skills.some(
                      (pin) =>
                        pin.id === entry.pin.id &&
                        pin.version === entry.pin.version &&
                        pin.contentHash === entry.pin.contentHash
                    )
                  return (
                    <SourceSkillRow
                      key={key}
                      entry={entry}
                      crossSourceName={collisions.has(key)}
                      hasNodeGrant={hasNodeGrant}
                      description={skill?.description}
                      resources={skill?.resources}
                      trusted={skill?.trusted}
                      actions={
                        skill && (
                          <div className="cap-actions">
                            {!skill.installed && (
                              <button
                                type="button"
                                className="cap-small"
                                disabled={busy}
                                onClick={() =>
                                  void act(
                                    {
                                      action: 'install-approved',
                                      id: skill.id,
                                      version: skill.version
                                    },
                                    skill.enabled
                                      ? '已安装。返回节点后选择此版本。'
                                      : '已安装，请启用后返回节点选择。',
                                    skill.name
                                  )
                                }
                              >
                                立即安装
                              </button>
                            )}
                            <button
                              type="button"
                              className="cap-small"
                              disabled={busy}
                              aria-label={
                                (skill.enabled ? '停用' : '启用') +
                                '技能 ' +
                                skill.name +
                                ' ' +
                                skill.version
                              }
                              onClick={() =>
                                void act(
                                  {
                                    action: 'enable-skill',
                                    id: skill.id,
                                    version: skill.version,
                                    enabled: !skill.enabled
                                  },
                                  skill.enabled
                                    ? '已停用此版本。'
                                    : skill.installed
                                      ? '已启用。返回节点后选择此版本。'
                                      : '已启用。若要按需安装，请在节点中重新授权。',
                                  skill.name
                                )
                              }
                            >
                              {skill.enabled ? '停用' : '启用'}
                            </button>
                            <button
                              type="button"
                              className="cap-icon"
                              title="移除技能"
                              aria-label={'移除技能 ' + skill.name + ' ' + skill.version}
                              disabled={busy}
                              onClick={() =>
                                void act(
                                  { action: 'remove-skill', id: skill.id, version: skill.version },
                                  '已移除此版本。',
                                  skill.name
                                )
                              }
                            >
                              <Icon name="trash" size={15} />
                            </button>
                          </div>
                        )
                      }
                    />
                  )
                })}
              </div>
              {hasMore && inventory.kind === 'ready' && (
                <div className="cap-actions">
                  <span className="cap-note">
                    目录已核对 {inventory.catalog.skills.length} / {inventory.catalog.total}{' '}
                    条；搜索仅匹配已读取项。
                  </span>
                  {inventory.moreError === 'changed' ? (
                    <button type="button" className="cap-small" onClick={refreshInventory}>
                      目录已变化，刷新后继续
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="cap-small"
                      disabled={loadingMore}
                      onClick={loadMore}
                    >
                      {loadingMore
                        ? '正在读取…'
                        : inventory.moreError
                          ? '读取失败，重试更多技能'
                          : '加载更多技能'}
                    </button>
                  )}
                </div>
              )}
              <SkillGuide />
            </>
          )}
          {servers && (
            <>
              <p className="cap-note">
                添加后先测试，再启用服务。连接失败或工具变更会使原授权失效。
              </p>
              <div className="cap-list">
                {connections.map((server) => (
                  <div className="cap-item" key={server.serverId}>
                    <div className="cap-main">
                      <div className="cap-title">
                        <span>{server.name}</span>
                        <span className="cap-flag">
                          {server.transport === 'stdio' ? '本地' : 'HTTP'}
                        </span>
                        <span className="cap-flag">
                          {server.enabled ? '已启用' : server.tools.length ? '已停用' : '待测试'}
                        </span>
                      </div>
                      <span className="cap-note cap-endpoint" title={server.endpoint}>
                        {server.endpoint}
                      </span>
                      <details className="cap-info-small">
                        <summary>
                          {server.tools.length
                            ? `查看 ${server.tools.length} 个工具`
                            : '查看连接详情'}
                        </summary>
                        <p className="cap-address">{server.endpoint}</p>
                        {server.tools.map((tool) => (
                          <p className="cap-tool-description" key={tool.name}>
                            <strong>{tool.name}</strong> · {tool.description}
                          </p>
                        ))}
                      </details>
                    </div>
                    <div className="cap-actions">
                      <button
                        type="button"
                        className="cap-small"
                        disabled={busy}
                        aria-label={'测试连接 ' + server.name}
                        onClick={() =>
                          void act(
                            { action: 'test-server', serverId: server.serverId },
                            '',
                            server.name
                          )
                        }
                      >
                        {actionKey === 'test-server' + server.serverId ? '测试中…' : '测试连接'}
                      </button>
                      <button
                        type="button"
                        className="cap-small"
                        disabled={busy || (!server.enabled && !server.tools.length)}
                        title={!server.tools.length ? '请先测试连接' : undefined}
                        aria-label={(server.enabled ? '停用' : '启用') + '服务 ' + server.name}
                        onClick={() =>
                          void act(
                            {
                              action: 'enable-server',
                              serverId: server.serverId,
                              enabled: !server.enabled
                            },
                            server.enabled ? '已停用此服务。' : '已启用。返回节点后选择工具。',
                            server.name
                          )
                        }
                      >
                        {server.enabled ? '停用' : '启用'}
                      </button>
                      <button
                        type="button"
                        className="cap-icon"
                        title="移除服务"
                        aria-label={'移除服务 ' + server.name}
                        disabled={busy}
                        onClick={() =>
                          void act(
                            { action: 'remove-server', serverId: server.serverId },
                            '已移除此服务。',
                            server.name
                          )
                        }
                      >
                        <Icon name="trash" size={15} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </ModalShell>
      {preview && (
        <SkillInstallDialog
          preview={preview}
          library={canManagePi ? library : { ...library, catalog: undefined }}
          close={finish}
        />
      )}
      {addingServer && <ServerDialog library={library} close={finish} />}
    </>
  )
}
