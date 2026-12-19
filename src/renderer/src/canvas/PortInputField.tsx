import { useEffect, useRef, useState } from 'react'
import type { WorkflowInput } from '@shared/agent-access/run-ops'
import type { PortDecl } from '@shared/types'
import { portCompatible } from '../nodes/registry'
import { useMediaStore } from '../stores/media'
import { AppSelect } from '../components/AppSelect'

type InputValue = WorkflowInput['value']
export type FieldStatus = 'empty' | 'pending' | 'invalid' | 'ready'
type MediaChoice = { value: Extract<InputValue, { kind: 'media' }>; name: string }
type MediaKind = 'image' | 'video' | 'audio' | 'file'

/**
 * 单个输入端口的受控控件：文本/Markdown/JSON 用 textarea，图片/视频用文件选择，
 * 音频/文件走系统选择器，any 提供类型下拉。值就绪时经 onChange 上报；清空/无效上报 null。
 * 由汇总表单（WorkflowInputsDialog）与单端口兜底弹窗（WorkflowInputDialog）共用。
 */
export function PortInputField({
  projectId,
  port,
  value,
  onChange,
  disabled
}: {
  projectId: string
  port: PortDecl
  value: InputValue | null
  onChange: (value: InputValue | null, status: FieldStatus) => void
  disabled?: boolean
}): React.JSX.Element {
  const initialText =
    value && value.kind !== 'media'
      ? value.kind === 'json'
        ? JSON.stringify(value.data)
        : value.text
      : ''
  const [text, setText] = useState(initialText)
  const [choice, setChoice] = useState<'text' | 'json' | MediaKind>('text')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [mediaLabel, setMediaLabel] = useState(value?.kind === 'media' ? '已选素材' : '')

  // 每次选择、手动放弃和卸载均撤销先前回执的资格，不让旧项目写入下一轮。
  const generation = useRef(0)
  const [accepted, setAccepted] = useState<MediaChoice | null>(
    value?.kind === 'media' ? { value, name: '已选素材' } : null
  )
  useEffect(
    () => () => {
      generation.current++
    },
    []
  )

  const kind = port.type === 'any' ? choice : port.type
  const media = kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'file'
  const nativePicker = kind === 'audio' || kind === 'file'
  const supported = media || kind === 'text' || kind === 'markdown' || kind === 'json'

  const onText = (raw: string, type = kind): void => {
    setText(raw)
    setError('')
    if (!raw.trim()) {
      onChange(null, 'empty')
      return
    }
    if (type === 'json') {
      try {
        onChange({ kind: 'json', data: JSON.parse(raw) }, 'ready')
      } catch {
        setError('请输入有效的 JSON')
        onChange(null, 'invalid')
      }
      return
    }
    onChange({ kind: type === 'markdown' ? 'markdown' : 'text', text: raw.trim() }, 'ready')
  }

  const begin = (label: string): number => {
    const token = ++generation.current
    setError('')
    setBusy(true)
    setMediaLabel(label)
    onChange(null, 'pending')
    return token
  }
  const fail = (token: number, reason: string): void => {
    if (token !== generation.current) return
    setBusy(false)
    setError(reason)
    onChange(null, 'invalid')
  }
  const apply = (next: MediaChoice | null): void => {
    generation.current++
    setAccepted(next)
    setBusy(false)
    setError('')
    setMediaLabel(next?.name ?? '')
    onChange(next?.value ?? null, next ? 'ready' : 'empty')
  }
  const importFile = async (file: File): Promise<void> => {
    const token = begin(file.name)
    if (file.size > 200 * 1024 * 1024) {
      fail(token, '请上传不超过 200 MB 的素材')
      return
    }
    try {
      const data = new Uint8Array(await file.arrayBuffer())
      if (token !== generation.current) return
      const result = await window.api.importMediaBuffer({
        projectId,
        name: file.name,
        mime: file.type || 'application/octet-stream',
        data
      })
      if (token !== generation.current) return
      if (!result.ok || !portCompatible(result.data.kind, kind)) {
        fail(token, '无法导入匹配的素材，请重新选择')
        return
      }
      apply({ value: { kind: 'media', mediaId: result.data.id }, name: file.name })
      void useMediaStore.getState().refresh(projectId)
    } catch {
      fail(token, '读取素材失败，请重试')
    }
  }

  const pickNative = async (): Promise<void> => {
    const previousError = error
    const token = begin('选择素材')
    try {
      const result = await window.api.pickMedia(projectId)
      if (token !== generation.current) return
      if (!result.ok || result.data.errors.length) {
        fail(token, '没有导入匹配的素材')
        return
      }
      if (!result.data.assets.length) {
        // 取消只恢复打开选择器前的状态，不能悄悄消除已有错误。
        if (previousError) fail(token, previousError)
        else apply(accepted)
        return
      }
      const asset = result.data.assets.find((item) => kind === 'file' || item.kind === kind)
      if (!asset) {
        fail(token, '没有导入匹配的素材')
        return
      }
      apply({ value: { kind: 'media', mediaId: asset.id }, name: asset.name ?? '已选素材' })
      void useMediaStore.getState().refresh(projectId)
    } catch {
      fail(token, '选择素材失败，请重试')
    }
  }

  return (
    <div className="workflow-input-fieldset">
      {port.type === 'any' && (
        <AppSelect
          modal
          aria-label="输入类型"
          value={choice}
          disabled={disabled}
          onChange={(event) => {
            const next = event.target.value as typeof choice
            setChoice(next)
            apply(null)
            if (next === 'text' || next === 'json') onText(media ? '' : text, next)
            else setText('')
          }}
        >
          <option value="text">文本</option>
          <option value="json">JSON</option>
          <option value="image">图片</option>
          <option value="video">视频</option>
          <option value="audio">音频</option>
          <option value="file">文件</option>
        </AppSelect>
      )}
      {nativePicker ? (
        <button
          type="button"
          className="btn-ghost"
          disabled={disabled || busy}
          onClick={() => void pickNative()}
        >
          {busy
            ? '正在导入…'
            : error
              ? '重新选择'
              : mediaLabel
                ? `已选：${mediaLabel}（重新选择）`
                : '选择素材'}
        </button>
      ) : media ? (
        <label className="workflow-input-file">
          {/* 原生文件控件只保留能力，视觉上换成与「选择素材」一致的按钮（2026-11-30）。 */}
          <input
            className="workflow-input-file-native"
            aria-label={port.name}
            type="file"
            accept={`${kind}/*`}
            disabled={disabled}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0]
              event.currentTarget.value = ''
              if (file) void importFile(file)
            }}
          />
          <span className="btn-ghost workflow-input-file-btn">
            {busy
              ? '正在导入…'
              : mediaLabel
                ? '重新选择'
                : kind === 'image'
                  ? '选择图片'
                  : '选择视频'}
          </span>
          {mediaLabel && <span className="workflow-input-file-name">{mediaLabel}</span>}
        </label>
      ) : supported ? (
        <textarea
          rows={4}
          maxLength={100000}
          disabled={disabled}
          placeholder={kind === 'json' ? '输入 JSON' : '输入本次运行使用的文本'}
          value={text}
          onChange={(event) => onText(event.target.value)}
        />
      ) : (
        <span className="workflow-input-unsupported">请先在画布上连接此类型的输入</span>
      )}
      {media && (busy || error) && (
        <div>
          {accepted && (
            <button
              type="button"
              className="btn-ghost"
              disabled={disabled}
              onClick={() => apply(accepted)}
            >
              使用上一个素材：{accepted.name}
            </button>
          )}
          <button
            type="button"
            className="btn-ghost"
            disabled={disabled}
            onClick={() => apply(null)}
          >
            {port.required ? '清除选择' : '跳过此项'}
          </button>
        </div>
      )}
      {error && (
        <div role="alert" className="workflow-input-error">
          {error}
        </div>
      )}
    </div>
  )
}
