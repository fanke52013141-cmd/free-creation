// LibTV 1.4.1 项目菜单栏：左上角 Logo 弹出项目管理菜单
import { useEffect, useRef, useState } from 'react'
import type { ProjectMeta } from '@shared/types'
import { toast } from '../stores/toast'
import { prepareCanvasDeparture, returnToProjectList } from './canvas-navigation'
import { useAppStore } from '../stores/app'
import { useConfirmStore } from '../stores/confirm'
import { Icon } from '../components/Icon'
import freeCreationLogo from '../assets/free-creation-logo.png'

interface ProjectMenuProps {
  project: ProjectMeta
  onCreateProject?: () => void
  onConfigureWorkspace?: () => void
}

export function ProjectMenu({ project, onCreateProject, onConfigureWorkspace }: ProjectMenuProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const setHome = useAppStore((s) => s.setHome)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  const goHome = async (): Promise<void> => {
    setOpen(false)
    await returnToProjectList(project.id)
  }

  const openDialog = (show: (() => void) | undefined): void => {
    // 菜单项会卸载，让 ModalShell 记录仍然可用的返回入口。
    triggerRef.current?.focus({ preventScroll: true })
    setOpen(false)
    show?.()
  }

  const removeCurrent = async (): Promise<void> => {
    setOpen(false)
    if (
      !(await useConfirmStore.getState().confirm({
        title: `删除项目「${project.name}」`,
        message: '删除后项目数据将不可恢复。',
        confirmText: '删除',
        danger: true
      }))
    )
      return
    try {
      await prepareCanvasDeparture(project.id)
      const res = await window.api.deleteProject(project.id)
      if (!res.ok || !res.data) {
        toast(res.ok ? '项目不存在或已删除' : res.error.message)
        return
      }
      if (useAppStore.getState().currentProject?.id !== project.id) return
      await window.api.closeProject()
      if (useAppStore.getState().currentProject?.id === project.id) setHome()
    } catch (error) {
      toast(error instanceof Error ? error.message : '删除失败，请重试')
    }
  }

  return (
    <div className="project-menu" ref={ref}>
      <button
        ref={triggerRef}
        className="logo-btn"
        aria-label="项目菜单"
        onClick={() => {
          setOpen((v) => !v)
        }}
      >
        <img className="canvas-brand-icon" src={freeCreationLogo} alt="" draggable={false} />
      </button>
      {open && (
        <div className="project-menu-panel">
          <button className="node-menu-item" onClick={() => void goHome()}>
            <span className="item-icon">
              <Icon name="home" size={17} />
            </span>
            <span>回到主页</span>
          </button>
          <button className="node-menu-item" onClick={() => void goHome()}>
            <span className="item-icon">
              <Icon name="assets" size={17} />
            </span>
            <span>全部项目</span>
          </button>
          <div className="node-menu-divider" />
          <button className="node-menu-item" onClick={() => openDialog(onCreateProject)}>
            <span className="item-icon">
              <Icon name="add" size={17} />
            </span>
            <span>创建新项目</span>
          </button>
          <button
            className="node-menu-item"
            onClick={() => openDialog(onConfigureWorkspace)}
          >
            <span className="item-icon"><Icon name="settings" size={17} /></span>
            <span>工作台节点设置</span>
          </button>
          <div className="node-menu-divider" />
          <button className="node-menu-item danger" onClick={() => void removeCurrent()}>
            <span className="item-icon">
              <Icon name="trash" size={17} />
            </span>
            <span>删除项目</span>
          </button>
        </div>
      )}
    </div>
  )
}
