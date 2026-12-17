import { useState } from 'react'
import { SourceSkillRow } from './SourceSkillRow'
import { skillCatalogKey, skillCatalogSourceConflicts } from './skill-catalog-presentation'
import { useSkillCatalog } from './useSkillCatalog'

/** Read-only comparison, next to the existing source-limited Flow checkbox list. */
export function FlowExpertPiCatalog({ projectId }: { projectId: string }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [revision, setRevision] = useState(0)
  const { read, loadingMore, loadMore } = useSkillCatalog(projectId, open, revision)
  const entries = read.kind === 'ready' ? read.catalog.skills : []
  const pi = entries.filter((entry) => entry.pin.source === 'pi')
  const collisions = skillCatalogSourceConflicts(entries)
  const partial =
    read.kind === 'ready' && read.catalog.errors.some((error) => error.source === 'pi')
  const hasMore = read.kind === 'ready' && read.catalog.skills.length < read.catalog.total

  return (
    <details
      className="agent-flow-targets"
      data-flow-pi-skills=""
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Pi 项目技能（仅查看）</summary>
      {open && (
        <>
          <p className="contract-settings-hint" role="note">
            上面的勾选只绑定 Flow 技能。下方是 Pi 项目目录，不在这里绑定。只有流程已经声明的固定 Pi 内容才可单独批准，独立节点授权不会带入流程。
          </p>
          {read.kind === 'loading' && (
            <p className="contract-settings-hint" role="status">
              正在核对项目技能…
            </p>
          )}
          {(read.kind === 'unavailable' || read.kind === 'legacy-host' || partial) && (
            <div role="status" className="contract-settings-hint">
              {partial ? '部分项目技能无法核对，只显示已验证记录。' : '未能读取项目技能。'}
              <button type="button" className="cap-small" onClick={() => setRevision((n) => n + 1)}>
                刷新项目技能
              </button>
            </div>
          )}
          {read.kind === 'ready' && !partial && !hasMore && pi.length === 0 && (
            <p className="contract-settings-hint" role="status">本项目没有 Pi 技能。</p>
          )}
          <div className="cap-list">
            {pi.map((entry) => (
              <SourceSkillRow
                key={skillCatalogKey(entry.pin)}
                entry={entry}
                crossSourceName={collisions.has(skillCatalogKey(entry.pin))}
                inFlow
              />
            ))}
          </div>
          {hasMore && read.kind === 'ready' && (
            <div className="cap-actions">
              <span className="cap-note">
                目录已核对 {read.catalog.skills.length} / {read.catalog.total} 条。
              </span>
              {read.moreError === 'changed' ? (
                <button
                  type="button"
                  className="cap-small"
                  onClick={() => setRevision((n) => n + 1)}
                >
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
                    : read.moreError
                      ? '读取失败，重试更多技能'
                      : '加载更多技能'}
                </button>
              )}
            </div>
          )}
        </>
      )}
    </details>
  )
}
