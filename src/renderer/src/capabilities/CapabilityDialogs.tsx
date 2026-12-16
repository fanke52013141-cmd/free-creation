import { useId, useRef, useState } from 'react'
import { ModalShell } from '../components/ModalShell'
import { modalBtn } from '../components/modal-btn'
import { useConfirmStore } from '../stores/confirm'
import { displayError, type CapabilityLibrary } from './useCapabilityLibrary'
import type { SkillPreview } from './selection'

type InstallMode = 'install' | 'trusted' | 'legacy'
interface AddProps {
  library: CapabilityLibrary
  close: (result?: string) => void
}

export function SkillInstallDialog({
  preview,
  library,
  close
}: AddProps & { preview: SkillPreview }): React.JSX.Element {
  const [choice, setMode] = useState<InstallMode>()
  const mode = choice ?? (library.catalog ? 'install' : undefined)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const skill = mode === 'legacy' && preview.legacy ? preview.legacy : preview.content
  const canInstall = mode === 'legacy' ? Boolean(preview.legacy) : Boolean(mode && library.catalog)
  const canSubmit = !busy && !library.loading && canInstall
  const cancel = useRef<HTMLButtonElement>(null)
  const submit = async (): Promise<void> => {
    if (!canSubmit) return
    setBusy(true)
    setError('')
    try {
      if (mode === 'legacy' && preview.legacy) {
        await library.installLegacy(preview.legacy)
        close('已导入兼容技能。返回节点选择后生效。')
      } else {
        const trusted = mode === 'trusted'
        await library.request({ action: 'install-skill', entries: preview.entries, trusted })
        close(
          trusted
            ? '已加入核准清单。启用后可在节点授权按需安装。'
            : '已安装。启用后可在节点选择该版本。'
        )
      }
    } catch (error) {
      setError(displayError(error))
      setBusy(false)
    }
  }
  return (
    <ModalShell
      size="m"
      title="核对技能包"
      className="cap-dialog"
      closeDisabled={busy}
      initialFocusRef={cancel}
      onClose={() => {
        if (!busy) close()
      }}
      closeOnEscape={!busy}
      closeOnOverlay={false}
      footerLeft={
        error ? (
          <p role="alert" className="cap-error">
            {error}
          </p>
        ) : busy ? (
          <p role="status" className="cap-note">
            正在处理，请稍候…
          </p>
        ) : undefined
      }
      footer={
        <>
          <button
            type="button"
            ref={cancel}
            className={modalBtn('secondary')}
            disabled={busy}
            onClick={() => close()}
          >
            取消
          </button>
          <button
            type="button"
            className={modalBtn('primary')}
            disabled={!canSubmit}
            onClick={() => void submit()}
          >
            {busy
              ? '提交中…'
              : !canInstall
                ? '等待项目能力'
                : mode === 'trusted'
                  ? '核准此版本'
                  : mode === 'legacy'
                    ? '导入兼容技能'
                    : '安装此版本'}
          </button>
        </>
      }
    >
      <div className="cap-stack">
        <div>
          <h3 className="cap-heading">
            {skill.name} · {skill.version}
          </h3>
          <p className="cap-note">{skill.description}</p>
        </div>
        <div className="cap-info">
          <span>
            本地来源：{preview.source} · {preview.entries.length} 个文件 ·{' '}
            {(preview.bytes / 1024).toFixed(1)} KiB
          </span>
          <span>
            工具：
            {skill.requiredTools.length
              ? skill.requiredTools.map((tool) => tool.id).join('、')
              : '无额外依赖'}{' '}
            · 不执行脚本
          </span>
          <details>
            <summary>查看指令和参考文件</summary>
            {preview.entries.map((entry) => (
              <div key={entry.path}>
                <strong>{entry.path}</strong>
                <pre className="cap-source">{entry.content}</pre>
              </div>
            ))}
          </details>
        </div>
        {!library.catalog && (
          <div className="cap-toolbar">
            <p className="cap-note" role="status">
              {library.loading ? '正在读取项目能力…' : library.piError || '等待项目能力。'}
              本机兼容导入需单独选择，不会自动替代项目安装。
            </p>
            <button
              type="button"
              className="cap-small"
              onClick={library.reload}
              disabled={busy || library.loading}
            >
              刷新项目能力
            </button>
          </div>
        )}
        <div className="cap-choices" role="radiogroup" aria-label="安装方式">
          {library.catalog && (
            <>
              <label className="cap-choice">
                <input
                  type="radio"
                  name="cap-install"
                  checked={mode === 'install'}
                  disabled={busy}
                  onChange={() => setMode('install')}
                />
                <span>
                  <strong>安装到当前项目</strong>
                  <small>初始停用。启用并选到节点后才会参与运行。</small>
                </span>
              </label>
              <label className="cap-choice">
                <input
                  type="radio"
                  name="cap-install"
                  checked={mode === 'trusted'}
                  disabled={busy}
                  onChange={() => setMode('trusted')}
                />
                <span>
                  <strong>核准按需安装</strong>
                  <small>
                    仅核准本次查看的文件版本。启用后，已获授权的 Agent 可按需安装，但不能自动绑定。
                  </small>
                </span>
              </label>
            </>
          )}
          {preview.legacy && (
            <label className="cap-choice">
              <input
                type="radio"
                name="cap-install"
                checked={mode === 'legacy'}
                disabled={busy}
                onChange={() => setMode('legacy')}
              />
              <span>
                <strong>兼容旧项目</strong>
                <small>导入本机兼容库。绑定时把完整内容写入节点，不参与按需安装。</small>
              </span>
            </label>
          )}
        </div>
      </div>
    </ModalShell>
  )
}

export function ServerDialog({ library, close }: AddProps): React.JSX.Element {
  const formId = useId()
  const [local, setLocal] = useState(false)
  const [tokenCleared, setTokenCleared] = useState(false)
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const token = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const nameField = useRef<HTMLInputElement>(null)
  const edited = useRef(false)
  const dismiss = async (): Promise<void> => {
    if (busy) return
    if (
      edited.current &&
      !(await useConfirmStore.getState().confirm({
        title: '放弃服务配置',
        message: '关闭后，未保存的连接设置将丢失。',
        danger: true,
        confirmText: '放弃配置'
      }))
    )
      return
    close()
  }
  const submit = async (): Promise<void> => {
    if (busy) return
    setError('')
    setBusy(true)
    const secret = token.current?.value.trim()
    try {
      if (token.current) token.current.value = ''
      await library.request(
        local
          ? { action: 'add-local-server', name: name.trim() }
          : {
              action: 'add-server',
              name: name.trim(),
              url: url.trim(),
              ...(secret ? { token: secret } : {})
            }
      )
      close('已保存服务。请先测试连接，再启用并为节点选择工具。')
    } catch (err) {
      setError(displayError(err) + (secret ? ' 令牌已清空，重试时请重新输入。' : ''))
      setBusy(false)
    }
  }
  return (
    <ModalShell
      title="添加 MCP 服务"
      className="cap-dialog"
      closeDisabled={busy}
      size="m"
      initialFocusRef={nameField}
      closeOnEscape={!busy}
      closeOnOverlay={false}
      onClose={() => void dismiss()}
      footerLeft={
        error ? (
          <p role="alert" className="cap-error">
            {error}
          </p>
        ) : busy ? (
          <p role="status" className="cap-note">
            正在处理，请稍候…
          </p>
        ) : undefined
      }
      footer={
        <>
          <button
            type="button"
            className={modalBtn('secondary')}
            disabled={busy}
            onClick={() => void dismiss()}
          >
            取消
          </button>
          <button
            type="submit"
            form={formId}
            className={modalBtn('primary')}
            disabled={busy || !name.trim() || (!local && !url.trim())}
          >
            {busy ? '正在添加…' : local ? '选择本地程序' : '保存连接'}
          </button>
        </>
      }
    >
      <form
        id={formId}
        className="cap-stack"
        onChange={() => {
          edited.current = true
        }}
        onSubmit={(event) => {
          event.preventDefault()
          if (name.trim() && (local || url.trim())) void submit()
        }}
      >
        <div className="cap-switch" role="group" aria-label="服务类型">
          <button
            type="button"
            disabled={busy}
            aria-pressed={!local}
            onClick={() => {
              setLocal(false)
              setError('')
            }}
          >
            远程 HTTP
          </button>
          <button
            type="button"
            disabled={busy}
            aria-pressed={local}
            onClick={() => {
              if (token.current?.value) {
                token.current.value = ''
                setTokenCleared(true)
              }
              setLocal(true)
              setError('')
            }}
          >
            本地 stdio
          </button>
        </div>
        <label className="modal-field">
          <span>服务名称</span>
          <input
            ref={nameField}
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={80}
            disabled={busy}
            placeholder="例如：素材库"
          />
        </label>
        {local ? (
          <p className="cap-note">
            仅选择已审查的本地 JS
            服务程序。测试或调用时会在本机运行该程序，请确认来源可信。不能输入安装命令。
          </p>
        ) : (
          <>
            <label className="modal-field">
              <span>服务地址</span>
              <input
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                type="url"
                maxLength={2048}
                autoComplete="off"
                spellCheck={false}
                placeholder="https://example.com/mcp"
                disabled={busy}
              />
            </label>
            <label className="modal-field">
              <span>访问令牌（可选）</span>
              <input
                ref={token}
                type="password"
                onChange={() => setTokenCleared(false)}
                autoComplete="new-password"
                maxLength={4096}
                disabled={busy}
                placeholder="仅在本机保存，不写入项目"
              />
            </label>
            <p className="cap-note">
              仅支持 HTTPS 或本机回环
              HTTP。地址请勿包含令牌或查询参数。测试仅请求工具列表，不会运行工具。
            </p>
          </>
        )}
        {tokenCleared && !error && (
          <p className="cap-note" role="status">
            切换为本地连接已清空远程令牌。切回远程时请按需重新输入。
          </p>
        )}
      </form>
    </ModalShell>
  )
}
