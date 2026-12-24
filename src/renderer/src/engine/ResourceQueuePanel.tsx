import { useEffect, useRef, useState } from 'react'
import { Tooltip } from '../components/Tooltip'
import {
  DEFAULT_PROJECT_CONCURRENCY, MAX_PROJECT_CONCURRENCY, DEFAULT_PROVIDER_CONCURRENCY
} from '@shared/engine/generation-concurrency'
import { saveProjectQueueLimit } from './project-queue-policy'
import { toast } from '../stores/toast'
import { setResourceLimit, useResourceQueue } from './resource-queue'
import { Icon } from '../components/Icon'
import { NumberStepper } from '../components/NumberStepper'

export function ResourceQueuePanel({ projectId }: { projectId: string }): React.JSX.Element {
  const details = useRef<HTMLDetailsElement>(null)
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const submitting = useRef(false)
  useEffect(() => {
    const panel = details.current
    if (!panel) return
    // Native <details> toggles synchronously; the toggle event can be delayed or
    // coalesced. A rapid outside click or Escape must not wait for React state.
    const closeOutside = (event: PointerEvent): void => {
      if (panel.open && !panel.contains(event.target as Node)) panel.open = false
    }
    const escape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || !panel.open) return
      panel.open = false
      panel.querySelector('summary')?.focus()
      event.preventDefault()
    }
    document.addEventListener('pointerdown', closeOutside, true)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', closeOutside, true)
      document.removeEventListener('keydown', escape)
    }
  }, [])

  const tasks = useResourceQueue((state) => state.tasks)
  const limits = useResourceQueue((state) => state.limits)
  const projectLimit = useResourceQueue((state) => state.projectLimits.get(projectId) ?? DEFAULT_PROJECT_CONCURRENCY)
  const updateLimit = async (value: number): Promise<void> => {
    if (submitting.current || !Number.isInteger(value) || value < 1 || value > MAX_PROJECT_CONCURRENCY || value === projectLimit) return
    submitting.current = true
    setSaving(true)
    try {
      if (!await saveProjectQueueLimit(projectId, value, window.api)) toast('项目并发上限未保存，请重试。')
    } finally {
      submitting.current = false
      setSaving(false)
    }
  }
  const visible = tasks.filter((task) => task.projectId === projectId)
  const running = visible.filter((task) => task.status === 'running').length
  const queued = visible.filter((task) => task.status !== 'running').length
  const statusLabel = `${running} 个任务运行中，${queued} 个任务排队中`
  return (
    <details
      className="resource-queue-control"
      ref={details}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      style={{ position: 'relative', marginLeft: 8 }}
    >
      <Tooltip label={`任务队列：${statusLabel}`} placement="bottom" allowButton disabled={open}>
        <summary className="resource-queue-summary topbar-icon-button" aria-label={statusLabel}>
          <span className="resource-queue-count">
            <Icon name="play" size={14} />
            <span>{running}</span>
          </span>
          <span className="resource-queue-count">
            <Icon name="history" size={14} />
            <span>{queued}</span>
          </span>
        </summary>
      </Tooltip>
      <div className="resource-queue-panel">
        <div className="resource-queue-settings">
          <label style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}>
            项目生成并发上限
            <span style={{ display: 'block', width: 96 }}>
              <NumberStepper ariaLabel="项目生成并发上限" min={1} max={MAX_PROJECT_CONCURRENCY} step={1}
                value={String(projectLimit)} disabled={saving} onChange={value => void updateLimit(Number(value))} />
            </span>
          </label>
          <p style={{ fontSize: 12 }}>同一模型连接最多并行 {DEFAULT_PROVIDER_CONCURRENCY} 个。节点显示「运行中」时，仍可能在等渠道名额，尚未提交生成。</p>
          {Object.entries({
            gpu: '本地 GPU',
            media: '媒体处理',
            local: '其他本地任务'
          }).map(([resource, label]) => (
            <label
              key={resource}
              style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}
            >
              {label}
              <span style={{ display: 'block', width: 96 }}>
                <NumberStepper
                  ariaLabel={label}
                  min={1}
                  max={64}
                  step={1}
                  value={String(limits[resource] ?? 1)}
                  onChange={(next) => {
                    const value = Number(next)
                    if (Number.isFinite(value)) setResourceLimit(resource, value)
                  }}
                />
              </span>
            </label>
          ))}
          <p style={{ fontSize: 12 }}>本地资源上限仅限当前窗口；调低额度不会中断已开始的任务。</p>
        </div>
        <div className="resource-queue-list">
          {visible.map((task) => (
            <div key={task.id} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, marginTop: 8 }}>
              <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                {task.workload && `${({ image: '图片', audio: '音频', ai: 'AI', video: '视频' })[task.workload]} · `}{task.label} · {task.status === 'preparing' ? '解析连接' : task.status === 'queued' ? '等待额度' : '运行中'}
              </span>
              <button type="button" className="btn-ghost small" onClick={task.cancel}>
                {task.resource.startsWith('video-recovery:') ? '停止等待' : task.stopsWorkflow ? '停止本次流程' : '取消'}
              </button>
            </div>
          ))}
        </div>
      </div>
    </details>
  )
}
