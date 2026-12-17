import type { ReactNode } from 'react'
import type { SkillCatalogEntry } from '@shared/skill-catalog'
import { SKILL_SOURCE_LABELS } from './skill-catalog-presentation'

export function SourceSkillRow({
  entry,
  crossSourceName,
  description,
  resources,
  trusted = false,
  hasNodeGrant = false,
  inFlow = false,
  actions
}: {
  entry: SkillCatalogEntry
  crossSourceName?: boolean
  description?: string
  resources?: readonly string[]
  trusted?: boolean
  hasNodeGrant?: boolean
  inFlow?: boolean
  actions?: ReactNode
}): React.JSX.Element {
  const { pin } = entry
  const ready = entry.availability === 'ready' && entry.installed && entry.enabled
  const usage =
    pin.source === 'flow'
      ? ready
        ? '需在支持该技能的专业 Agent 中绑定；目录不代表绑定。'
        : '当前不可用于新的 Flow 绑定。'
      : inFlow
        ? '此处仅查看项目技能。若已在流程中声明固定 Pi 内容，请到「本流程固定 Pi 内容授权」明确批准。'
        : hasNodeGrant
          ? ready
            ? '本节点已授权此版本；该授权不适用于其他节点或 Agent Flow。'
            : '本节点已有此授权引用，但版本当前不可用。'
          : ready
            ? '可在独立节点中选择并单独授权；仅安装、启用不等于授权。'
            : '安装并启用后，仍须在独立节点中单独授权。'

  return (
    <div className="cap-item" data-skill-source={pin.source} data-skill-id={pin.id}>
      <div className="cap-main">
        <div className="cap-title">
          <span>
            {entry.name} · {pin.version}
          </span>
          <span className="cap-flag">{SKILL_SOURCE_LABELS[pin.source]}</span>
          <span className="cap-flag">{entry.installed ? '已安装' : '待安装'}</span>
          <span className="cap-flag">{entry.enabled ? '已启用' : '已停用'}</span>
          {trusted && <span className="cap-flag">已核准</span>}
        </div>
        {crossSourceName && (
          <span className="cap-note">两个来源存在同名或同标识技能，请按来源和版本区分。</span>
        )}
        {description && <span className="cap-note">{description}</span>}
        <span className="cap-note">{usage}</span>
        <details className="cap-info-small">
          <summary>版本详情 · {entry.resourceCount} 个参考文件</summary>
          <div>标识：{pin.id}</div>
          <div>内容摘要：{pin.contentHash}</div>
          {resources?.map((file) => (
            <div key={file}>{file}</div>
          ))}
        </details>
      </div>
      {actions}
    </div>
  )
}
