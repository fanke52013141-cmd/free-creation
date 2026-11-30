import { useMemo } from 'react'
import type { CompositeManifest } from '@shared/composite/manifest'
import { planCompositeUpgrade } from '@shared/composite/upgrade'
import { COMPOSITE_PORT_TYPE_LABELS, countRequiredInputs } from '@shared/composite/input-plan'
import { ModalShell } from '../components/ModalShell'
import { modalBtn } from '../components/modal-btn'
import '../library/library.css'

export interface CompositePublishValidationIssue {
  code: string
  path: string
  message: string
}

interface Props {
  capabilityName: string
  /** 最新已发布版本 manifest；首次发布为 null。 */
  baseManifest: CompositeManifest | null
  nextManifest: CompositeManifest
  validationIssues: CompositePublishValidationIssue[]
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}

function versionLabel(version: string): string {
  return version.replace(/\.0\.0$/, '.0')
}

/**
 * 发布预览（W2-B，Stitch 屏幕 799a9a6cac9a4709ad5af67fc910dcfa）：
 * 基准/目标版本、接口差异、阻断问题与引用版本。差异复用实例升级同一份
 * planCompositeUpgrade 纯函数；校验问题阻断发布，升级阻断只作警示——
 * 已绑定实例仍按固定版本运行，升级需另行预检。
 */
export function CompositePublishPreview({
  capabilityName,
  baseManifest,
  nextManifest,
  validationIssues,
  busy,
  onCancel,
  onConfirm
}: Props): React.JSX.Element {
  const plan = useMemo(
    () => (baseManifest ? planCompositeUpgrade(baseManifest, nextManifest, []) : null),
    [baseManifest, nextManifest]
  )
  const impact = plan?.impact ?? null
  const diffCount = impact
    ? impact.addedInputs.length +
      impact.removedInputs.length +
      impact.addedOutputs.length +
      impact.removedOutputs.length +
      impact.typeChanged.length +
      impact.requiredChanged.length +
      impact.schemaChanged.length +
      impact.cardinalityChanged.length
    : 0
  const capabilityDeps = (nextManifest.dependencies ?? []).filter(
    (dep) => dep.kind === 'capability'
  )
  const blocked = validationIssues.length > 0
  const requiredInputCount = countRequiredInputs(nextManifest.inputs)

  return (
    <ModalShell
      size="m"
      title="另存为新版本"
      className="composite-publish-preview"
      ariaLabel="另存为新版本预览"
      onClose={() => !busy && onCancel()}
      closeOnEscape={!busy}
      closeOnOverlay={!busy}
      footer={
        <>
          <button type="button" className={modalBtn('secondary')} disabled={busy} onClick={onCancel}>
            取消
          </button>
          <button
            type="button"
            className={modalBtn('primary')}
            disabled={busy || blocked}
            title={blocked ? '发布校验未通过，请先修复阻断问题' : '确认发布新版本'}
            onClick={onConfirm}
          >
            {busy ? '发布中…' : '确认发布'}
          </button>
        </>
      }
    >
      {/* 2026-11-21 弹窗统一：壳换 ModalShell（composite-publish-preview 为验收钩子类）。 */}
      <div
        onKeyDown={(event) => {
          event.stopPropagation()
        }}
      >
      <div className="composite-publish-versions">
        <span className="composite-publish-version-badge">
          基准 v{baseManifest ? versionLabel(baseManifest.version) : '—'}
        </span>
            <span className="composite-publish-version-arrow" aria-hidden="true">
              →
            </span>
            <span className="composite-publish-version-badge is-target">
              目标 v{versionLabel(nextManifest.version)}
            </span>
            <span className="composite-publish-name" title={capabilityName}>
              {capabilityName}
            </span>
          </div>

          {/* NF-5.1（2026-11-30）：发布前把「实例要喂什么、产出什么」摊开——输入清单即运行形态契约。 */}
          <section className="composite-modal-section" aria-label="公开接口" data-testid="composite-publish-contract">
            <h4>公开接口</h4>
            <p className="composite-modal-empty">
              {requiredInputCount === 0
                ? '无必填输入：实例可直接运行'
                : `运行需 ${requiredInputCount} 个必填输入（可连线或弹窗补充）`}
              ；{nextManifest.inputs.length} 个输入 · {nextManifest.outputs.length} 个输出 ·{' '}
              {nextManifest.graph.nodes.length} 个内部节点
            </p>
            {nextManifest.inputs.length > 0 && (
              <ul className="composite-diff-list">
                {nextManifest.inputs.map((input) => (
                  <li key={`ci-${input.id}`}>
                    <span className="composite-diff-tag">{COMPOSITE_PORT_TYPE_LABELS[input.type]}</span>
                    <code>{input.id}</code>
                    <span className="composite-diff-label">
                      {input.label}
                      {input.required ? ' · 必填' : ''}
                      {input.cardinality === 'many' ? ' · 多值' : ''}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {nextManifest.outputs.length > 0 && (
              <ul className="composite-diff-list">
                {nextManifest.outputs.map((output) => (
                  <li key={`co-${output.id}`}>
                    <span className="composite-diff-tag is-added">
                      {COMPOSITE_PORT_TYPE_LABELS[output.type]}
                    </span>
                    <code>{output.id}</code>
                    <span className="composite-diff-label">{output.label}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="composite-modal-section">
            <h4>接口差异{impact ? `（${diffCount} 项）` : ''}</h4>
            {!impact ? (
              <p className="composite-modal-empty">首次发布，无历史接口可比较。</p>
            ) : diffCount === 0 ? (
              <p className="composite-modal-empty">接口无变化。</p>
            ) : (
              <ul className="composite-diff-list">
                {impact.addedInputs.map((portId) => (
                  <li key={`ai-${portId}`}>
                    <span className="composite-diff-tag is-added">+ 新增输入</span>
                    <code>{portId}</code>
                  </li>
                ))}
                {impact.addedOutputs.map((portId) => (
                  <li key={`ao-${portId}`}>
                    <span className="composite-diff-tag is-added">+ 新增输出</span>
                    <code>{portId}</code>
                  </li>
                ))}
                {impact.removedInputs.map((portId) => (
                  <li key={`ri-${portId}`}>
                    <span className="composite-diff-tag is-removed">− 移除输入</span>
                    <code>{portId}</code>
                  </li>
                ))}
                {impact.removedOutputs.map((portId) => (
                  <li key={`ro-${portId}`}>
                    <span className="composite-diff-tag is-removed">− 移除输出</span>
                    <code>{portId}</code>
                  </li>
                ))}
                {impact.typeChanged.map((change) => (
                  <li key={`tc-${change.portId}`}>
                    <span className="composite-diff-tag is-changed">~ 类型变更</span>
                    <code>{change.portId}</code>
                    <span className="composite-diff-detail">
                      {change.from} → {change.to}
                    </span>
                  </li>
                ))}
                {impact.schemaChanged.map((change) => (
                  <li key={`sc-${change.portId}`}>
                    <span className="composite-diff-tag is-changed">~ Schema 变更</span>
                    <code>{change.portId}</code>
                    <span className="composite-diff-detail">
                      {change.from ?? '无'} → {change.to ?? '无'}
                    </span>
                  </li>
                ))}
                {impact.requiredChanged.map((change) => (
                  <li key={`rc-${change.portId}`}>
                    <span className="composite-diff-tag is-changed">~ 必填性</span>
                    <code>{change.portId}</code>
                    <span className="composite-diff-detail">
                      {change.from ? '必填' : '可选'} → {change.to ? '必填' : '可选'}
                    </span>
                  </li>
                ))}
                {impact.cardinalityChanged.map((change) => (
                  <li key={`cc-${change.portId}`}>
                    <span className="composite-diff-tag is-changed">~ 基数</span>
                    <code>{change.portId}</code>
                    <span className="composite-diff-detail">
                      {change.from} → {change.to}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="composite-modal-section">
            <h4>阻断问题</h4>
            {blocked ? (
              <ul className="composite-issue-list is-blocking">
                {validationIssues.map((issue, index) => (
                  <li key={`${issue.code}-${index}`}>
                    <code>[{issue.code}]</code> {issue.path}: {issue.message}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="composite-modal-pass">发布校验通过。</p>
            )}
            {impact && impact.breaking.length > 0 && (
              <ul className="composite-issue-list is-warning">
                {impact.breaking.map((item, index) => (
                  <li key={`${item.portId}-${index}`}>
                    <code>{item.portId}</code> {item.reason}
                    {item.nodeId
                      ? `（节点 ${item.nodeId}${item.edgeId ? ` / 边 ${item.edgeId}` : ''}）`
                      : ''}
                    <span className="composite-diff-detail">
                      已绑定实例仍按原版本运行；升级到本版本前需先处理。
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="composite-modal-section">
            <h4>引用版本</h4>
            {capabilityDeps.length === 0 ? (
              <p className="composite-modal-empty">不引用其他节点流。</p>
            ) : (
              <ul className="composite-dep-list">
                {capabilityDeps.map((dep) => (
                  <li key={`${dep.id}@${dep.version ?? '?'}`}>
                    <code>
                      {dep.id}@{dep.version ?? '?'}
                    </code>
                  </li>
                ))}
              </ul>
            )}
          </section>
      </div>
    </ModalShell>
  )
}
