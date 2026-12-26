import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { projectDirectory } from '@shared/project-directory'
import type { ProjectMeta } from '@shared/types'
import { Icon } from '../components/Icon'
import { reportCanvasFailure } from './canvas-diagnostics'
import { switchCanvasProject } from './canvas-navigation'
import './project-switcher.css'

type Directory = { status: 'loading' | 'failed' } | { status: 'ready'; projects: ProjectMeta[] }

export function ProjectSwitcher({ projectId }: { projectId: string }): React.JSX.Element {
  const id = useId()
  const button = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const switching = useRef(false)
  const pinned = useRef(false)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [directory, setDirectory] = useState<Directory>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [error, setError] = useState('')
  const [busyTarget, setBusyTarget] = useState<string | null>(null)
  const matches =
    directory.status === 'ready' ? projectDirectory(directory.projects, query, true) : []

  const close = (): void => {
    clearTimeout(closeTimer.current)
    pinned.current = false
    setOpen(false)
    setQuery('')
    setError('')
  }
  const closeOnExit = (): void => {
    clearTimeout(closeTimer.current)
    closeTimer.current = setTimeout(() => {
      if (!pinned.current && !switching.current && !panel.current?.contains(document.activeElement))
        close()
    }, 260)
  }

  useEffect(() => () => clearTimeout(closeTimer.current), [])

  useEffect(() => {
    if (!open) return
    let current = true
    void window.api
      .listProjects()
      .then((result) => {
        if (!current) return
        if (!result.ok) throw new Error('PROJECT_LIST_FAILED')
        setDirectory({ status: 'ready', projects: result.data })
      })
      .catch(() => {
        if (current) {
          reportCanvasFailure(projectId, 'switch-list')
          setDirectory({ status: 'failed' })
        }
      })
    return () => {
      current = false
    }
  }, [attempt, open, projectId])

  useLayoutEffect(() => {
    if (!open) return
    const position = (): void => {
      if (!button.current || !panel.current) return
      const anchor = button.current.getBoundingClientRect()
      const width = Math.max(0, Math.min(288, window.innerWidth - 24))
      panel.current.style.width = `${width}px`
      panel.current.style.left = `${Math.max(12, Math.min(anchor.left - width - 8, window.innerWidth - width - 12))}px`
      panel.current.style.bottom = `${Math.max(12, window.innerHeight - anchor.top + 4)}px`
      panel.current.style.maxHeight = `${Math.max(80, anchor.top - 16)}px`
    }
    position()
    window.addEventListener('resize', position)
    return () => window.removeEventListener('resize', position)
  }, [open])

  useLayoutEffect(() => {
    if (open && list.current) list.current.scrollTop = query.trim() ? 0 : list.current.scrollHeight
  }, [open, query, directory])

  useEffect(() => {
    if (!open) return
    const onOutside = (event: PointerEvent): void => {
      const target = event.target as Node
      if (
        !panel.current?.contains(target) &&
        !button.current?.contains(target) &&
        !switching.current
      )
        close()
    }
    const onEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || switching.current) return
      event.preventDefault()
      event.stopPropagation()
      if (panel.current?.contains(document.activeElement)) button.current?.focus()
      close()
    }
    document.addEventListener('pointerdown', onOutside, true)
    window.addEventListener('keydown', onEscape, true)
    return () => {
      document.removeEventListener('pointerdown', onOutside, true)
      window.removeEventListener('keydown', onEscape, true)
    }
  }, [open])

  const select = async (target: ProjectMeta): Promise<void> => {
    if (switching.current) return
    if (target.id === projectId) {
      button.current?.focus()
      close()
      return
    }
    switching.current = true
    setBusyTarget(target.id)
    setError('')
    try {
      await switchCanvasProject(projectId, target.id)
      close()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '切换失败，请重试')
    } finally {
      switching.current = false
      setBusyTarget(null)
    }
  }

  return (
    <>
      <button
        ref={button}
        className="palette-item"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onPointerEnter={(event) => {
          if (event.pointerType === 'touch') return
          clearTimeout(closeTimer.current)
          setOpen(true)
        }}
        onPointerLeave={closeOnExit}
        onClick={(event) => {
          if (pinned.current && !switching.current) {
            close()
            return
          }
          pinned.current = true
          setOpen(true)
          if (event.detail === 0) requestAnimationFrame(() => field.current?.focus())
        }}
      >
        <span className="palette-icon">
          <Icon name="folder" size={20} />
        </span>
        <span className="palette-label">项目</span>
      </button>
      {open &&
        createPortal(
          <div
            ref={panel}
            id={id}
            className="project-switcher"
            role="region"
            aria-label="切换项目"
            onPointerEnter={() => clearTimeout(closeTimer.current)}
            onPointerLeave={closeOnExit}
          >
            <input
              ref={field}
              className="project-switcher-filter"
              aria-label="按名称筛选项目"
              placeholder="筛选项目"
              value={query}
              maxLength={200}
              onChange={(event) => setQuery(event.target.value)}
            />
            {error && (
              <div role="alert" className="project-switcher-message">
                {error}
              </div>
            )}
            {directory.status === 'loading' && (
              <div role="status" className="project-switcher-message">
                正在读取项目…
              </div>
            )}
            {directory.status === 'failed' && (
              <button
                type="button"
                className="project-switcher-row"
                onClick={() => {
                  setDirectory({ status: 'loading' })
                  setAttempt((value) => value + 1)
                }}
              >
                读取失败，重试
              </button>
            )}
            <div className="project-switcher-list" ref={list} aria-busy={busyTarget !== null}>
              {directory.status === 'ready' &&
                (matches.length === 0 ? (
                  <div className="project-switcher-message">
                    {query.trim() ? '未找到匹配的项目' : '暂无项目'}
                  </div>
                ) : (
                  matches.map((project) => (
                    <button
                      key={project.id}
                      type="button"
                      className="project-switcher-row"
                      aria-current={project.id === projectId ? 'page' : undefined}
                      aria-label={project.name}
                      title={project.name}
                      disabled={busyTarget !== null}
                      onClick={() => void select(project)}
                    >
                      {project.name}
                    </button>
                  ))
                ))}
            </div>
          </div>,
          document.body
        )}
    </>
  )
}
