// 对话消息的共享视图：Markdown 正文、代码块与可折叠的思考过程。
// 沉浸式对话工作台（ChatSidePanel）与悬浮对话窗（ChatFloatingWindow）共用同一份渲染逻辑，
// skin 只决定类名前缀，样式分别由 chat-dialog.css 与 chat-floating.css 负责。
import { isValidElement, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Icon } from '../components/Icon'
import { copyText } from './chat-clipboard'

export type ChatMessageSkin = 'dialog' | 'float'

function markdownText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(markdownText).join('')
  if (isValidElement<{ children?: ReactNode }>(node)) return markdownText(node.props.children)
  return ''
}

function MarkdownPre({
  children,
  skin
}: {
  children?: ReactNode
  skin: ChatMessageSkin
}): React.JSX.Element {
  const child = isValidElement<{ className?: string }>(children) ? children : null
  const language = child?.props.className?.match(/language-([\w-]+)/)?.[1] ?? '代码'
  const content = markdownText(children).replace(/\n$/, '')
  return (
    <div className={`chat-${skin}-code-block`}>
      <div>
        <span>{language}</span>
        <button type="button" className="chat-code-copy" onClick={() => copyText(content)}>
          <Icon name="copy" size={12} /> 复制
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  )
}

function markdownComponents(skin: ChatMessageSkin): Components {
  return {
    pre: ({ children }) => <MarkdownPre skin={skin}>{children}</MarkdownPre>,
    a: ({ children, href, ...props }) => (
      <a {...props} href={href} target="_blank" rel="noreferrer">
        {children}
      </a>
    )
  }
}

const COMPONENTS: Record<ChatMessageSkin, Components> = {
  dialog: markdownComponents('dialog'),
  float: markdownComponents('float')
}

export function MarkdownMessage({
  content,
  skin = 'dialog'
}: {
  content: string
  skin?: ChatMessageSkin
}): React.JSX.Element {
  return (
    <div className={`chat-${skin}-markdown`}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={COMPONENTS[skin]}>
        {content}
      </ReactMarkdown>
    </div>
  )
}

export function ReasoningBlock({
  content,
  live = false,
  skin = 'dialog'
}: {
  content: string
  live?: boolean
  skin?: ChatMessageSkin
}): React.JSX.Element {
  const wasLive = useRef(live)
  const [expanded, setExpanded] = useState(live)

  useLayoutEffect(() => {
    if (wasLive.current !== live) {
      setExpanded(Boolean(live))
      wasLive.current = live
    }
  }, [live])

  const base = `chat-${skin}-reasoning`
  return (
    <section
      className={`${base}${live ? ' is-live' : ''}${expanded ? ' is-expanded' : ''}`}
      aria-label={live ? '思考中' : '思考过程'}
    >
      <button
        type="button"
        className={`${base}-header`}
        aria-expanded={expanded}
        aria-label={`${expanded ? '收起' : '展开'}思考过程`}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className={`${base}-state`}>
          <span className={`${base}-dot`} aria-hidden="true" />
          <Icon name="spark" size={14} />
          <strong>{live ? '思考中' : '思考过程'}</strong>
        </span>
        <span className={`${base}-toggle`} aria-hidden="true">
          <span className={`${base}-expand`}>点击展开</span>
          <span className={`${base}-collapse`}>点击收起</span>
          <svg className="chat-reasoning-chevron" viewBox="0 0 24 24" focusable="false">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </span>
      </button>
      <div className={`${base}-content`} aria-hidden={!expanded}>
        {content.trim() ? (
          <MarkdownMessage skin={skin} content={content} />
        ) : (
          <p className={`${base}-placeholder`}>等待模型返回思考内容…</p>
        )}
      </div>
    </section>
  )
}
