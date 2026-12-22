import { useEffect, useId, useRef, useState } from 'react'
import type { PortDecl } from '@shared/types'
import {
  MAX_FORM_INPUT_ITEMS,
  type FormInputValue,
  type ScalarInput
} from '../engine/workflow-inputs'
import { portCompatible } from '../nodes/registry'
import { useMediaStore } from '../stores/media'
import { AppSelect } from '../components/AppSelect'
import './workflow-run-inputs.css'

type MediaKind = 'image' | 'video' | 'audio' | 'file'
export type FieldStatus = 'ready' | 'empty' | 'pending' | 'invalid'
type Report = (value: FormInputValue | null, status: FieldStatus) => void
type Row = {
  id: number
  name: string
  file?: File
  mediaKind?: MediaKind
  state: FieldStatus
  value?: ScalarInput
  error?: string
}

function asFormValues(items: ScalarInput[]): FormInputValue | null {
  return !items.length ? null : items.length === 1 ? items[0] : { kind: 'ordered', values: items }
}

function textValue(raw: string, kind: string): [FormInputValue | null, FieldStatus] {
  if (!raw.trim()) return [null, 'empty']
  if (kind === 'json') {
    try {
      return [{ kind: 'json', data: JSON.parse(raw) }, 'ready']
    } catch {
      return [null, 'invalid']
    }
  }
  return [{ kind: kind === 'markdown' ? 'markdown' : 'text', text: raw.trim() }, 'ready']
}

/** Files reserve an ordered slot before their first await. A completion may update
 * only that slot: replacing/removing a slot or unmounting retires its token. */
export function PortInputField({
  projectId,
  port,
  value,
  onChange,
  disabled,
  labelId
}: {
  projectId: string
  port: PortDecl
  value: FormInputValue | null
  onChange: Report
  disabled?: boolean
  labelId?: string
}): React.JSX.Element {
  const first = value?.kind === 'ordered' ? value.values[0] : value
  const initialText =
    !first || first.kind === 'media'
      ? ''
      : first.kind === 'json'
        ? JSON.stringify(first.data)
        : first.text
  const [text, setText] = useState(initialText)
  const draft = useRef({ raw: initialText, kind: port.type === 'any' ? 'text' : String(port.type) })
  const [choice, setChoice] = useState<'text' | 'json' | MediaKind>('text')
  const [invalidText, setInvalidText] = useState(false)
  const seq = useRef(0)
  const initialRows: Row[] = value
    ? (value.kind === 'ordered' ? value.values : [value])
        .filter((v) => v.kind === 'media')
        .map((v, i) => ({ id: -1 - i, name: '已选素材', state: 'ready', value: v }))
    : []
  const [rows, setRows] = useState<Row[]>(initialRows)
  const live = useRef(rows)
  // Scalar replacement invalidates the form immediately; the last good item is
  // only restored after an explicit choice, or an unchanged native chooser cancellation.
  const [lastGood, setLastGood] = useState<Row | null>(initialRows.length === 1 ? initialRows[0] : null)
  const alive = useRef(true)
  const [limit, setLimit] = useState(false)
  const errorId = useId()
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      live.current = []
      uploadQueue.current.length = 0
    }
  }, [])
  const kind = port.type === 'any' ? choice : port.type
  const many = port.dir === 'in' && port.cardinality === 'many'
  const media = kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'file'
  const nativePicker = kind === 'audio' || kind === 'file'
  const label = labelId ? { 'aria-labelledby': labelId } : { 'aria-label': port.name }
  const emitRows = (next: Row[], overflow = false): void => {
    if (!alive.current) return
    live.current = next
    setRows(next)
    if (!many && next.length === 1 && next[0].state === 'ready' && next[0].value?.kind === 'media') {
      setLastGood(next[0])
    }
    const current = draft.current
    const textual = ['text', 'markdown', 'json'].includes(current.kind)
    const [v, status] = textual ? textValue(current.raw, current.kind) : ([null, 'empty'] as const)
    const saved = next.flatMap((r) => (r.value ? [r.value] : []))
    if (v && v.kind !== 'ordered') saved.push(v)
    const excess = overflow || saved.length > MAX_FORM_INPUT_ITEMS
    const bad = excess || status === 'invalid' || next.some((r) => r.state === 'invalid')
    const pending = next.some((r) => r.state === 'pending')
    const result = asFormValues(saved)
    setLimit(excess)
    setInvalidText(status === 'invalid')
    onChange(
      bad || pending ? null : result,
      bad ? 'invalid' : pending ? 'pending' : result ? 'ready' : 'empty'
    )
  }

  const replace = (id: number, replacement: Row[]): void => {
    if (!alive.current || !live.current.some((r) => r.id === id)) return
    emitRows(
      live.current.flatMap((r) => (r.id === id ? replacement : [r])),
      overflowRef.current
    )
  }
  const overflowRef = useRef(false)
  const apply = (next: Row[], overflow = false): void => {
    overflowRef.current = overflow
    emitRows(next, overflow)
  }
  const readFile = async (row: Row, expected: MediaKind): Promise<void> => {
    const active = (): boolean => alive.current && live.current.some((r) => r.id === row.id)
    const fail = (message: string): void =>
      replace(row.id, [{ ...row, state: 'invalid', error: message }])
    if (!row.file || !active()) return
    if (row.file.size > 200 * 1024 * 1024) {
      fail('素材超过 200 MB，请移除并重新选择')
      return
    }
    try {
      const data = new Uint8Array(await row.file.arrayBuffer())
      if (!active()) return
      const result = await window.api.importMediaBuffer({
        projectId,
        name: row.name,
        mime: row.file.type || 'application/octet-stream',
        data
      })
      if (!active()) return
      if (!result.ok || !portCompatible(result.data.kind, expected)) {
        fail('无法导入匹配的素材')
        return
      }
      replace(row.id, [
        {
          id: row.id,
          name: row.name,
          state: 'ready',
          value: { kind: 'media', mediaId: result.data.id }
        }
      ])
      void useMediaStore.getState().refresh(projectId)
    } catch {
      if (active()) fail('读取素材失败')
    }
  }
  const uploadQueue = useRef<Array<() => Promise<void>>>([])
  const inFlight = useRef(0)
  const enqueue = (job: () => Promise<void>): void => {
    uploadQueue.current.push(job)
    const pump = (): void => {
      while (alive.current && inFlight.current < 2 && uploadQueue.current.length) {
        const next = uploadQueue.current.shift()!
        inFlight.current++
        void next().finally(() => {
          inFlight.current--
          pump()
        })
      }
    }
    pump()
  }
  const selectFiles = (files: File[]): void => {
    if (!files.length || !media) return
    if (many && live.current.length + files.length > MAX_FORM_INPUT_ITEMS) {
      apply(live.current, true)
      return
    }
    const added: Row[] = (many ? files : files.slice(0, 1)).map((file) => ({
      id: ++seq.current,
      name: file.name,
      file,
      mediaKind: kind as MediaKind,
      state: 'pending'
    }))
    apply([...(many ? live.current : []), ...added])
    for (const row of added) enqueue(() => readFile(row, kind as MediaKind))
  }
  const pickNative = async (): Promise<void> => {
    if (!nativePicker) return
    if (many && live.current.length >= MAX_FORM_INPUT_ITEMS) {
      apply(live.current, true)
      return
    }
    const beforePicker = [...live.current]
    const waiting: Row = { id: ++seq.current, name: '选择素材', state: 'pending' }
    apply([...(many ? live.current : []), waiting])
    try {
      const result = await window.api.pickMedia(projectId)
      if (!alive.current || !live.current.some((r) => r.id === waiting.id)) return
      if (!result.ok || result.data.errors.length) throw new Error('选择素材失败')
      const assets = result.data.assets
      if (!assets.length) {
        // If another picker was already in flight, never restore its retired
        // token as a pending row which could no longer complete.
        if (!many && beforePicker.some((r) => r.state === 'pending')) {
          replace(waiting.id, [{ ...waiting, state: 'invalid', error: '旧选择未完成，请重新选择或清除' }])
        } else replace(waiting.id, many ? [] : beforePicker)
        return
      }
      if (assets.some((a) => kind !== 'file' && a.kind !== kind))
        throw new Error('所选素材类型不匹配')
      if (!many && assets.length > 1) throw new Error('此端口仅接收一项，请只选一个文件')
      if (live.current.length - 1 + assets.length > MAX_FORM_INPUT_ITEMS)
        throw new Error('所选素材过多，请减少数量')
      replace(
        waiting.id,
        assets.map((a) => ({
          id: ++seq.current,
          name: a.name || '已选素材',
          state: 'ready',
          value: { kind: 'media', mediaId: a.id }
        }))
      )
      void useMediaStore.getState().refresh(projectId)
    } catch (e) {
      replace(waiting.id, [
        { ...waiting, state: 'invalid', error: e instanceof Error ? e.message : '选择素材失败' }
      ])
    }
  }
  const move = (index: number, delta: number): void => {
    const items = [...live.current]
    ;[items[index], items[index + delta]] = [items[index + delta], items[index]]
    apply(items)
  }
  const editText = (raw: string, as: string): void => {
    draft.current = { raw, kind: as }
    setText(raw)
    apply(live.current)
  }
  const appendText = (): void => {
    const [v, status] = textValue(text, kind)
    if (
      status !== 'ready' ||
      !v ||
      v.kind === 'ordered' ||
      live.current.length >= MAX_FORM_INPUT_ITEMS
    )
      return
    draft.current = { raw: '', kind }
    setText('')
    apply([...live.current, { id: ++seq.current, name: text.trim(), value: v, state: 'ready' }])
  }
  const switchChoice = (next: typeof choice): void => {
    // On "any/many" previously accepted/queued items belong to their own slots,
    // independent of the type of the NEXT item. Do not erase them.
    const raw = !media && (next === 'text' || next === 'json') ? draft.current.raw : ''
    draft.current = { raw, kind: next }
    setText(raw)
    setChoice(next)
    if (!many) setLastGood(null)
    apply(many ? live.current : [])
  }
  return (
    <div className="workflow-input-fieldset">
      {port.type === 'any' && (
        <AppSelect
          modal
          aria-label="输入类型"
          value={choice}
          disabled={disabled}
          onChange={(event) => switchChoice(event.target.value as typeof choice)}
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
          disabled={disabled}
          onClick={() => void pickNative()}
        >
          {many ? '添加素材' : rows.length ? '重新选择' : '选择素材'}
        </button>
      ) : media ? (
        <label className="workflow-input-file">
          <input
            {...label}
            className="workflow-input-file-native"
            type="file"
            accept={kind + '/*'}
            multiple={many}
            disabled={disabled}
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? [])
              event.currentTarget.value = ''
              selectFiles(files)
            }}
          />
          <span className="btn-ghost workflow-input-file-btn">
            {many && rows.length
              ? '继续添加'
              : rows.length
                ? '重新选择'
                : kind === 'image'
                  ? '选择图片'
                  : '选择视频'}
          </span>
        </label>
      ) : kind === 'text' || kind === 'markdown' || kind === 'json' ? (
        <>
          <textarea
            {...label}
            rows={4}
            maxLength={100000}
            aria-invalid={invalidText || undefined}
            aria-describedby={invalidText ? errorId : undefined}
            disabled={disabled}
            placeholder={many ? (kind === 'json' ? '输入 JSON，运行时一并提交' : '输入文本，运行时一并提交')
              : kind === 'json' ? '输入 JSON' : '输入本次运行使用的文本'}
            value={text}
            onChange={(event) => editText(event.target.value, kind)}
          />
          {many && (
            <button
              type="button"
              className="btn-ghost"
              disabled={
                disabled || !text.trim() || invalidText || rows.length >= MAX_FORM_INPUT_ITEMS
              }
              title="当前内容会随运行提交；继续填写时才需添加"
              onClick={appendText}
            >
              再填一项
            </button>
          )}
        </>
      ) : (
        <span className="workflow-input-unsupported">请先在画布上连接此类型的输入</span>
      )}
      {rows.length > 0 && (
        <ol className="wf-run-items" aria-label={port.name + '的本轮输入'}>
          {rows.map((row, index) => (
            <li key={row.id}>
              <span className="wf-run-filename" title={row.name}>
                {many ? index + 1 + '. ' : ''}
                {row.name}
              </span>
              {row.state === 'pending' && <span role="status">正在导入…</span>}
              {row.state === 'invalid' && (
                <span role="alert" className="workflow-input-error">
                  {row.error}
                </span>
              )}
              {row.state === 'invalid' && row.file && row.file.size <= 200 * 1024 * 1024 && (
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={disabled}
                  onClick={() => {
                    const retry = {
                      ...row,
                      id: ++seq.current,
                      state: 'pending' as const,
                      error: undefined
                    }
                    replace(row.id, [retry])
                    enqueue(() => readFile(retry, row.mediaKind ?? (kind as MediaKind)))
                  }}
                >
                  重试
                </button>
              )}
              {many && rows.length > 1 && (
                <>
                  <button
                    type="button"
                    className="btn-ghost"
                    aria-label={'上移 ' + row.name}
                    disabled={disabled || index === 0}
                    onClick={() => {
                      move(index, -1)
                    }}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    aria-label={'下移 ' + row.name}
                    disabled={disabled || index === rows.length - 1}
                    onClick={() => {
                      move(index, 1)
                    }}
                  >
                    ↓
                  </button>
                </>
              )}
              {!many && row.state === 'invalid' && lastGood && (
                <button type="button" className="btn-ghost" disabled={disabled}
                  onClick={() => apply([lastGood])}>使用上一个素材：{lastGood.name}</button>
              )}
              <button
                type="button"
                className="btn-ghost"
                aria-label={'移除 ' + row.name}
                disabled={disabled}
                onClick={() => {
                  if (!many) setLastGood(null)
                  apply(live.current.filter((r) => r.id !== row.id))
                }}
              >
                {many || row.state !== 'invalid' ? '移除' : port.required ? '清除选择' : '跳过此项'}
              </button>
            </li>
          ))}
        </ol>
      )}
      {invalidText && (
        <div id={errorId} role="alert" className="workflow-input-error">
          请输入有效的 JSON
        </div>
      )}
      {limit && (
        <div role="alert" className="workflow-input-error">
          每个端口最多 {MAX_FORM_INPUT_ITEMS} 项。请减少后重选。
          {media && (
            <button type="button" className="btn-ghost" onClick={() => apply(live.current)}>
              保留现有选择
            </button>
          )}
        </div>
      )}
    </div>
  )
}
