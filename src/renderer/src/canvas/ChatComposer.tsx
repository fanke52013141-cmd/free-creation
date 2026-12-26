import type { ChatMessage } from '@shared/types'
import type { ChatImageResolution } from '@shared/chat-image-skill'
import { AppSelect } from '../components/AppSelect'
import { Icon } from '../components/Icon'
import { canPinChatReply } from '../nodes/chatData'
import { TextModelSelect } from '../nodes/specs/bodies/shared'
import { useGatewayStore } from '../stores/gateway'
import { chatImageResolutionLabel } from './chat-image-resolution'
import { copyText } from './chat-clipboard'
import { chatVisionBlockReason, chatVisionImageSource, chatVisionWindowIsCompressed } from './chat-vision-readiness'
import type { ChatWorkbench } from './use-chat-workbench'
import './chat-workbench.css'

type WorkspaceProps = { chat: ChatWorkbench; floating?: boolean }

/** Full and floating views share one composer and keyboard/attachment policy. */
export function ChatComposer({ chat, floating = false }: WorkspaceProps): React.JSX.Element {
  const {
    project,
    data,
    model,
    imageSkill,
    imageOptions,
    draft,
    setDraft,
    draftImages,
    setDraftImages,
    running,
    importingAttachments,
    mode,
    setSendMode,
    inputRef,
    fileInputRef,
    featureKey,
    save,
    send,
    sources
  } = chat
  const prefix = floating ? 'chat-float-' : 'chat-dialog-'
  const busy = running || importingAttachments
  const imageUnavailable =
    mode === 'image' &&
    (!imageOptions.length ||
      (!!imageSkill.modelKey && !imageOptions.some((item) => item.key === imageSkill.modelKey)))
  const compressed = chatVisionWindowIsCompressed(data)
  const proposed = [...chat.messages, { role: 'user' as const, images: draftImages }]
  const requiresImageInput = mode === 'chat' && !!chatVisionImageSource(proposed, compressed)
  const visionReason = requiresImageInput ? chatVisionBlockReason(proposed, model.option?.model, compressed) : ''
  const reason = !project
    ? '项目未就绪'
    : importingAttachments
      ? '正在添加附件…'
      : chat.editingIndex !== null
        ? '先保存或取消消息修改'
        : mode === 'chat'
          ? model.reason || visionReason
          : imageUnavailable
            ? '请选择可用的图片模型'
            : draftImages.length
              ? '请切回对话模式分析图片，或移除图片附件'
              : ''
  const modelClass = floating ? 'chat-float-select chat-float-model' : 'chat-dialog-model-select'
  const controls = (
    <>
      <AppSelect
        modal
        menuSide="top"
        aria-label="发送方式"
        className={floating ? 'chat-float-select chat-float-mode' : 'chat-dialog-mode'}
        value={mode}
        disabled={busy}
        onChange={(event) => setSendMode(event.target.value === 'image' ? 'image' : 'chat')}
      >
        <option value="chat">对话</option>
        <option value="image" disabled={!imageSkill.enabled}>
          生图
        </option>
      </AppSelect>
      {mode === 'chat' ? (
        <TextModelSelect
          modal
          menuSide="top"
          ariaLabel={floating ? '对话模型' : '发送栏文本模型'}
          className={modelClass}
          value={data.modelKey}
          featureKey={featureKey}
          requiresImageInput={requiresImageInput}
          disabled={busy}
          onChange={(modelKey) => save({ modelKey })}
        />
      ) : (
        <>
          <AppSelect
            modal
            menuSide="top"
            aria-label={floating ? '生图模型' : '发送栏图片模型'}
            className={modelClass}
            value={imageSkill.modelKey}
            disabled={busy}
            onChange={(event) => chat.selectImageModel(event.target.value)}
          >
            <option value="">默认图片模型</option>
            {imageSkill.modelKey && imageUnavailable && (
              <option value={imageSkill.modelKey} disabled>
                原模型不可用
              </option>
            )}
            {imageOptions.map((item) => (
              <option
                key={item.key}
                value={item.key}
                data-trigger-label={item.model.name || item.model.id}
              >
                {item.label}
              </option>
            ))}
          </AppSelect>
          <AppSelect
            modal
            menuSide="top"
            aria-label="生图分辨率"
            className={
              floating ? 'chat-float-select chat-float-resolution' : 'chat-dialog-resolution'
            }
            value={chat.effectiveResolution}
            disabled={busy}
            onChange={(event) =>
              save({
                imageSkill: {
                  ...imageSkill,
                  resolution: event.target.value as ChatImageResolution
                }
              })
            }
          >
            {chat.resolutionOptions.map((item) => (
              <option value={item} key={item}>
                {chatImageResolutionLabel(item)}
              </option>
            ))}
          </AppSelect>
        </>
      )}
    </>
  )
  const toolbar = (
    <>
      <button
        type="button"
        className={floating ? 'chat-float-iconbtn' : 'chat-dialog-add-file'}
        aria-label="添加附件"
        title="添加图片、文本或文档附件"
        disabled={busy}
        onClick={() => fileInputRef.current?.click()}
      >
        <Icon name="attach" size={17} />
      </button>
      {floating ? controls : <div className="chat-dialog-skill-controls">{controls}</div>}
      <button
        type="button"
        className={prefix + 'send'}
        aria-label="发送消息"
        title={reason || '发送（Enter）'}
        disabled={!draft.trim() || busy || !!reason || (mode === 'chat' && !model.option)}
        onClick={() => void send()}
      >
        <Icon name={floating ? 'arrow-up' : 'send'} size={17} />
      </button>
    </>
  )
  const attachments = [
    ...draftImages.map((image) => ({
      key: image.mediaId,
      name: image.name,
      scope: '本次消息',
      icon: 'image' as const,
      remove: () => setDraftImages((list) => list.filter((item) => item.mediaId !== image.mediaId))
    })),
    ...(data.documents ?? []).map((document, index) => ({
      key: document.name + '-' + index,
      name: document.name,
      scope: '当前会话',
      icon: 'document' as const,
      remove: () => chat.removeDocument(index)
    }))
  ]
  const attachmentList = (
    <div className={prefix + 'attachments'} role="group" aria-label="已添加的附件">
      {attachments.map((item) => (
        <span
          className={prefix + 'attachment'}
          key={item.key}
          title={item.scope + '：' + item.name}
        >
          <Icon name={item.icon} size={14} />
          <span>{item.name}</span>
          <button
            type="button"
            className={prefix + 'attachment-remove'}
            aria-label={'移除 ' + item.name}
            disabled={busy}
            onClick={item.remove}
          >
            <Icon name="close" size={12} />
          </button>
        </span>
      ))}
    </div>
  )
  return (
    <>
      <footer className={prefix + 'composer'}>
        {!!sources.length && (
          <div
            className="chat-context-line"
            title={sources
              .map((item) => item.title + (item.available ? '' : '（等待输出）'))
              .join('\n')}
          >
            <Icon name="link" size={13} />
            <span>
              上游引用 ·{' '}
              {sources
                .map((item) => item.title + (item.available ? '' : '（等待输出）'))
                .join('、')}
            </span>
          </div>
        )}
        {attachments.length > 2 ? (
          <details className="chat-attachment-drawer">
            <summary>已添加 {attachments.length} 个附件</summary>
            {attachmentList}
          </details>
        ) : attachments.length > 0 ? (
          attachmentList
        ) : null}
        <textarea
          ref={inputRef}
          aria-label="输入消息"
          title="Enter 发送，Shift + Enter 换行"
          value={draft}
          rows={1}
          placeholder={mode === 'image' ? '描述想生成的图片…' : '输入消息，Enter 发送'}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Enter' && !event.shiftKey) {
              event.stopPropagation()
              event.preventDefault()
              if (!event.repeat && !reason) void send()
            }
          }}
        />
        {reason && (
          <div className="chat-compose-reason" role="status">
            {reason}
            {visionReason && !model.options.some(entry => entry.model.verifiedImageInput) && (
              <button type="button" className="btn-ghost small" onClick={() => useGatewayStore.getState().openCatalog()}>
                到模型管理验证识图
              </button>
            )}
          </div>
        )}
        {floating ? <div className="chat-float-toolbar">{toolbar}</div> : toolbar}
      </footer>
      <input
        ref={fileInputRef}
        type="file"
        accept=".txt,.md,.json,.csv,.log,.xml,.html,.htm,.js,.ts,.py,.yaml,.yml,.png,.jpg,.jpeg,.webp,.gif,.pdf,.docx,.xlsx,.pptx"
        multiple
        hidden
        onChange={(event) => void chat.handleFileUpload(event)}
      />
    </>
  )
}

export function ChatDeliveryBar({ chat }: WorkspaceProps): React.JSX.Element | null {
  const { delivery } = chat.data
  if (!delivery) return null
  const source = chat.conversations.find((item) => item.id === delivery.sessionId)?.title
  return (
    <div className="chat-output-bar">
      <Icon name="link" size={14} />
      <span title={(source ?? '固定版本') + ' · ' + delivery.versionId + '\n' + delivery.content}>
        <strong>已固定输出</strong> · {delivery.content.slice(0, 160)}
      </span>
      <button
        type="button"
        aria-label="恢复自动输出"
        title="恢复输出当前会话最新完成的回复"
        disabled={chat.running || chat.importingAttachments}
        onClick={chat.release}
      >
        恢复自动输出
      </button>
    </div>
  )
}

export function ChatMessageActions({
  chat,
  floating = false,
  index
}: WorkspaceProps & { index: number }): React.JSX.Element {
  const message = chat.messages[index]
  const disabled = chat.running || chat.importingAttachments || chat.editingIndex !== null
  const iconClass = floating ? 'chat-float-iconbtn' : 'chat-dialog-icon-btn'
  const pinned = !!chat.data.delivery && message.deliveryVersion === chat.data.delivery.versionId
  return (
    <div className={floating ? 'chat-float-msg-actions' : 'chat-dialog-message-actions'}>
      <button
        type="button"
        className={iconClass}
        aria-label="复制"
        title="复制"
        onClick={() => copyText(message.content)}
      >
        <Icon name="copy" size={13} />
      </button>
      {message.role === 'user' && (
        <button
          type="button"
          className={iconClass}
          aria-label="编辑"
          title="编辑"
          disabled={disabled}
          onClick={() => chat.beginEdit(index)}
        >
          <Icon name="edit" size={13} />
        </button>
      )}
      <button
        type="button"
        className={iconClass}
        aria-label="重新生成"
        title="重新生成"
        disabled={disabled}
        onClick={() => void chat.regenerateFrom(index)}
      >
        <Icon name="refresh" size={13} />
      </button>
      {canPinChatReply(message) && (
        <button
          type="button"
          className="chat-use-reply"
          aria-label="固定为下游输出"
          aria-pressed={pinned}
          disabled={disabled || pinned}
          title={
            pinned
              ? '已固定，后续回复不会替换此版本'
              : chat.data.delivery
                ? '用这条回复替换当前固定的输出'
                : '固定后，即使继续对话或切换会话，下游仍使用此版本'
          }
          onClick={() => chat.pin(index)}
        >
          <Icon name={pinned ? 'check' : 'link'} size={13} />
          {pinned ? '已固定' : '固定输出'}
        </button>
      )}
    </div>
  )
}

export function ChatMessageDetails({
  message,
  live
}: {
  message: ChatMessage
  live: boolean
}): React.JSX.Element | null {
  const refs = message.inputRefs
  const steps = message.agentSteps
  if (refs?.length)
    return (
      <details className="chat-event-list">
        <summary>引用 {refs.length} 个上游输入</summary>
        {refs.map((item, index) => (
          <div key={index} title={item.contentHash}>
            {item.nodeId} · {item.portId} · {item.versionId || item.contentHash.slice(7, 19)}
          </div>
        ))}
      </details>
    )
  const interrupted = message.completion === 'streaming' && !live
  if (!steps?.length)
    return interrupted ? (
      <p className="chat-event-list" data-alert="true" role="status">
        回复中断，未作为下游输出。可重新生成。
      </p>
    ) : null
  const failed = steps?.some((item) => item.status === 'failed')
  return (
    <details className="chat-event-list" data-alert={interrupted || failed}>
      <summary>
        {interrupted
          ? '回复中断，未作为下游输出'
          : failed
            ? '有工具执行失败'
            : live
              ? '正在处理'
              : '执行记录'}{' '}
        · {steps?.length ?? 0} 步
      </summary>
      {steps?.map((step, index) => (
        <div key={index}>
          {step.name} ·{' '}
          {step.status === 'failed'
            ? '失败'
            : step.status === 'done'
              ? '已完成'
              : live
                ? '执行中'
                : '未完成'}
        </div>
      ))}
    </details>
  )
}
