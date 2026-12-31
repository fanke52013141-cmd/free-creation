import { useEffect, useState } from 'react'
import type { MediaAsset } from '@shared/types'
import {
  PROJECT_ANCHOR_ROLES,
  PROJECT_CREATIVE_BRIEF_LIMITS,
  PROJECT_CREATIVE_NOTE_LIMIT,
  emptyProjectCreativeBrief,
  projectAnchorIntegrityLabel,
  projectAnchorRoleLabel,
  projectAnchorStatusLabel,
  type ProjectAnchorRole,
  type ProjectCreativeBrief,
  type ProjectCreativeState
} from '@shared/project-creative'
import { ModalShell } from './ModalShell'
import { modalBtn } from './modal-btn'
import { toast } from '../stores/toast'
import './project-creative-panel.css'

interface ProjectCreativePanelProps {
  projectId: string
  projectName: string
  onClose: () => void
}

const BRIEF_FIELDS: Array<{
  key: keyof ProjectCreativeBrief
  label: string
  placeholder: string
  wide?: boolean
}> = [
  {
    key: 'goal',
    label: '创作目标',
    placeholder: '例如：为春季课程招生制作一组主视觉，突出“轻松上岸”的氛围。',
    wide: true
  },
  {
    key: 'audience',
    label: '目标受众与使用场景',
    placeholder: '例如：备考学员；用于小红书封面、公众号头图和课程详情页。'
  },
  {
    key: 'style',
    label: '风格要求',
    placeholder: '例如：暖色、扁平插画、留白充足；避免复杂背景。',
    wide: true
  },
  {
    key: 'mustKeep',
    label: '必须保留',
    placeholder: '例如：品牌 Logo 的蓝橙色、人物戴眼镜、固定标题文案。'
  },
  {
    key: 'mustAvoid',
    label: '必须避免',
    placeholder: '例如：不要出现真实姓名、不要使用荧光色、不要夸张比例。'
  },
  {
    key: 'delivery',
    label: '交付说明',
    placeholder: '例如：每组 3 张 3:4 竖图，主标题不超过 12 字。'
  }
]

export function ProjectCreativePanel({
  projectId,
  projectName,
  onClose
}: ProjectCreativePanelProps): React.JSX.Element {
  const [state, setState] = useState<ProjectCreativeState | null>(null)
  const [media, setMedia] = useState<MediaAsset[]>([])
  const [brief, setBrief] = useState<ProjectCreativeBrief>(emptyProjectCreativeBrief)
  const [dirty, setDirty] = useState(false)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [selectedMediaId, setSelectedMediaId] = useState('')
  const [role, setRole] = useState<ProjectAnchorRole>('primary-style')
  const [note, setNote] = useState('')

  const load = async (): Promise<void> => {
    setLoading(true)
    setError('')
    try {
      const [creativeRes, mediaRes] = await Promise.all([
        window.api.creativeGet(projectId),
        window.api.listMedia(projectId)
      ])
      if (!creativeRes.ok) {
        setError(creativeRes.error.message)
        return
      }
      setState(creativeRes.data)
      setBrief(creativeRes.data.profile.brief)
      setDirty(false)
      if (mediaRes.ok) {
        setMedia(mediaRes.data.filter((item) => item.kind === 'image' || item.kind === 'video'))
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    // 放到下一帧再触发读取，避免 effect 内同步 setState 造成级联渲染。
    const timer = window.setTimeout(() => void load(), 0)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId])

  const applyState = (next: ProjectCreativeState): void => {
    setState(next)
    setBrief(next.profile.brief)
    setDirty(false)
    setError('')
  }

  const run = async (
    label: string,
    action: () => Promise<void>,
    successMessage: string
  ): Promise<void> => {
    setBusy(label)
    setError('')
    try {
      await action()
      toast(successMessage)
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      setError(message)
      toast(`保存失败：${message}`)
    } finally {
      setBusy(null)
    }
  }

  const saveBrief = async (): Promise<void> => {
    if (!state) return
    await run(
      'brief',
      async () => {
        const res = await window.api.creativeUpdate({
          projectId,
          expectedCreativeRevision: state.creativeRevision,
          brief
        })
        if (!res.ok) throw new Error(res.error.message)
        applyState(res.data)
      },
      '项目说明书已保存'
    )
  }

  const addAnchor = async (): Promise<void> => {
    if (!state) return
    if (!selectedMediaId) {
      setError('请先选择一张属于当前项目的图片或视频作为参考媒体')
      return
    }
    await run(
      'upsert',
      async () => {
        const res = await window.api.creativeAnchorUpsert({
          projectId,
          expectedCreativeRevision: state.creativeRevision,
          mediaId: selectedMediaId,
          role,
          note
        })
        if (!res.ok) throw new Error(res.error.message)
        applyState(res.data)
        setSelectedMediaId('')
        setNote('')
      },
      '候选参考锚点已添加，请点击“确认”后才生效'
    )
  }

  const confirmAnchor = async (anchorId: string): Promise<void> => {
    if (!state) return
    await run(
      `confirm:${anchorId}`,
      async () => {
        const res = await window.api.creativeAnchorConfirm({
          projectId,
          expectedCreativeRevision: state.creativeRevision,
          anchorId
        })
        if (!res.ok) throw new Error(res.error.message)
        applyState(res.data)
      },
      '视觉参考锚点已确认'
    )
  }

  const disableAnchor = async (anchorId: string): Promise<void> => {
    if (!state) return
    await run(
      `disable:${anchorId}`,
      async () => {
        const res = await window.api.creativeAnchorDisable({
          projectId,
          expectedCreativeRevision: state.creativeRevision,
          anchorId
        })
        if (!res.ok) throw new Error(res.error.message)
        applyState(res.data)
      },
      '视觉参考锚点已停用'
    )
  }

  const mediaName = (mediaId: string): string => {
    const asset = media.find((item) => item.id === mediaId)
    return asset ? asset.name || asset.id : `未找到媒体（${mediaId}）`
  }

  return (
    <ModalShell
      size="l"
      title="项目创作档案"
      eyebrow={projectName}
      ariaLabel="项目创作档案"
      onClose={() => !busy && onClose()}
      closeOnEscape={busy === null}
      closeOnOverlay={busy === null}
      footer={
        <>
          <button
            type="button"
            className={modalBtn('secondary')}
            disabled={busy !== null}
            onClick={onClose}
          >
            关闭
          </button>
          <button
            type="button"
            className={modalBtn('primary')}
            disabled={busy !== null || !state || !dirty}
            onClick={() => void saveBrief()}
          >
            {busy === 'brief' ? '保存中…' : '保存项目说明书'}
          </button>
        </>
      }
    >
      <div className="creative-panel">
        {error && (
          <div className="creative-error" role="alert">
            {error}
          </div>
        )}
        {loading ? (
          <div className="creative-loading">正在读取项目创作档案…</div>
        ) : !state ? (
          <div className="creative-loading">未能读取项目创作档案。</div>
        ) : (
          <>
            <section className="creative-section" aria-label="项目说明书">
              <div className="creative-section-head">
                <div>
                  <h3>项目说明书</h3>
                </div>
                <span className="creative-revision-badge">档案修订 {state.creativeRevision}</span>
              </div>
              <div className="creative-brief-grid">
                {BRIEF_FIELDS.map((field) => (
                  <label
                    key={field.key}
                    className={`creative-field ${field.wide ? 'is-wide' : ''}`}
                  >
                    <span>{field.label}</span>
                    <textarea
                      rows={field.key === 'goal' || field.key === 'style' ? 3 : 2}
                      maxLength={PROJECT_CREATIVE_BRIEF_LIMITS[field.key]}
                      value={brief[field.key]}
                      placeholder={field.placeholder}
                      onChange={(event) => {
                        const value = event.target.value
                        setBrief((current) => ({ ...current, [field.key]: value }))
                        setDirty(true)
                      }}
                    />
                  </label>
                ))}
              </div>
            </section>

            <section className="creative-section" aria-label="视觉参考锚点">
              <div className="creative-section-head">
                <div>
                  <h3>视觉参考锚点</h3>
                  <p>候选锚点经你确认后生效。</p>
                </div>
                <button
                  type="button"
                  className="creative-refresh"
                  disabled={busy !== null}
                  onClick={() => {
                    if (dirty && !window.confirm('刷新会放弃尚未保存的说明书修改，继续吗？')) return
                    void load()
                  }}
                >
                  刷新档案
                </button>
              </div>

              <div className="creative-anchor-form">
                <label className="creative-field">
                  <span>参考媒体</span>
                  <select
                    value={selectedMediaId}
                    onChange={(event) => setSelectedMediaId(event.target.value)}
                  >
                    <option value="">选择当前项目的图片或视频…</option>
                    {media.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.kind === 'image' ? '图片' : '视频'} · {item.name || item.id}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="creative-field">
                  <span>用途</span>
                  <select
                    value={role}
                    onChange={(event) => setRole(event.target.value as ProjectAnchorRole)}
                  >
                    {PROJECT_ANCHOR_ROLES.map((item) => (
                      <option key={item} value={item}>
                        {projectAnchorRoleLabel(item)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="creative-field is-wide">
                  <span>备注（可选）</span>
                  <input
                    type="text"
                    maxLength={PROJECT_CREATIVE_NOTE_LIMIT}
                    value={note}
                    placeholder="说明这个素材要固定哪些特征"
                    onChange={(event) => setNote(event.target.value)}
                  />
                </label>
                <div className="creative-anchor-form-actions">
                  <button
                    type="button"
                    className={modalBtn('secondary')}
                    disabled={busy !== null || media.length === 0}
                    onClick={() => void addAnchor()}
                  >
                    {busy === 'upsert' ? '添加中…' : '添加候选锚点'}
                  </button>
                  {media.length === 0 && (
                    <span className="creative-hint">
                      当前项目还没有图片或视频素材，请先在画布中导入。
                    </span>
                  )}
                </div>
              </div>

              <div className="creative-anchor-list">
                {state.profile.anchors.length === 0 ? (
                  <div className="creative-empty">还没有视觉参考锚点。</div>
                ) : (
                  state.profile.anchors.map((anchor) => (
                    <article
                      key={anchor.anchorId}
                      className={`creative-anchor-card status-${anchor.status}`}
                    >
                      <div className="creative-anchor-head">
                        <strong>{projectAnchorRoleLabel(anchor.role)}</strong>
                        <span className={`creative-badge status-${anchor.status}`}>
                          {projectAnchorStatusLabel(anchor.status)}
                        </span>
                        {anchor.status === 'confirmed' && (
                          <span className={`creative-badge integrity-${anchor.integrity}`}>
                            {projectAnchorIntegrityLabel(anchor.integrity)}
                          </span>
                        )}
                      </div>
                      <div className="creative-anchor-meta">
                        媒体：{mediaName(anchor.mediaId)} · 锚点 {anchor.anchorId}
                      </div>
                      {anchor.note && <div className="creative-anchor-note">{anchor.note}</div>}
                      {anchor.issue && (
                        <div className="creative-anchor-issue">
                          媒体文件或内容已变化（{anchor.issue}），请重新添加候选锚点并确认。
                        </div>
                      )}
                      {anchor.status !== 'disabled' && (
                        <div className="creative-anchor-actions">
                          {anchor.status === 'candidate' && (
                            <button
                              type="button"
                              className="creative-mini-btn primary"
                              disabled={busy !== null}
                              onClick={() => void confirmAnchor(anchor.anchorId)}
                            >
                              {busy === `confirm:${anchor.anchorId}` ? '确认中…' : '确认为参考'}
                            </button>
                          )}
                          <button
                            type="button"
                            className="creative-mini-btn"
                            disabled={busy !== null}
                            onClick={() => void disableAnchor(anchor.anchorId)}
                          >
                            {busy === `disable:${anchor.anchorId}` ? '停用中…' : '停用'}
                          </button>
                        </div>
                      )}
                    </article>
                  ))
                )}
              </div>
            </section>
          </>
        )}
      </div>
    </ModalShell>
  )
}
