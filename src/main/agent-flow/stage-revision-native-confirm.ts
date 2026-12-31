// No renderer modal, IPC boolean or requester text is an approval. All pages share the original
// trusted window, default-cancel decision, single AbortSignal and five-minute deadline.
import type { BrowserWindow, MessageBoxOptions } from 'electron'
import type { StageRevisionHistoryConfirmation } from './stage-revision-history'
import type { StageRevisionConfirmation } from './stage-revision-host'
import { nativeWorkspaceConfirmation } from './workspace-native-confirm'

type NativeShow = (
  owner: BrowserWindow,
  options: MessageBoxOptions
) => Promise<{ response: number }>
const json = (v: unknown): string =>
  JSON.stringify(v).replace(
    /[\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/gu,
    (c) => '\\u' + c.codePointAt(0)!.toString(16).padStart(4, '0')
  )
const value = (v: StageRevisionConfirmation['before']): string =>
  v.kind === 'text' ? '文本 ' + json(v.text) : 'JSON ' + json(v.data)
/** Native short-page review avoids UI truncation. JSON quoting escapes user-supplied line breaks,
 * delimiters and bidi controls unambiguously. Never skip a long field, change, or affected node. */
export function revisionConfirmationPages(p: StageRevisionConfirmation): string[] {
  const sections = [
    [
      '版本及分支',
      '项目 ' +
        json(p.projectId) +
        '\n节点 ' +
        json(p.nodeId) +
        '\n阶段 ' +
        json(p.stageKey) +
        '\n修订凭据 ' +
        json(p.revisionId) +
        '\n正式基版 ' +
        json(p.baseVersionId) +
        '\n分支 ' +
        json(p.branchId) +
        '\n试稿修订 ' +
        p.expectedRevision
    ],
    ['当前正式稿', value(p.before)],
    ['拟采用试稿', value(p.after)],
    ['受影响环节', json(p.affected)],
    ['保留环节', json(p.retained)],
    ['确认效果', '本次采用本身无模型费用，不自动运行后续环节。采用与恢复／继续是不同操作。']
  ]
  return confirmationPages(sections)
}
function confirmationPages(sections: string[][]): string[] {
  const pages: string[] = []
  for (const [label, content] of sections) {
    const points = Array.from(content),
      n = Math.max(1, Math.ceil(points.length / 520))
    const part: string[] = []
    for (let i = 0; i < n; i++)
      part.push(
        '【' +
          label +
          (n > 1 ? ' ' + (i + 1) + '/' + n : '') +
          '】\n' +
          points.slice(i * 520, (i + 1) * 520).join('')
      )
    for (const s of part) {
      const last = pages.length - 1
      if (last >= 0 && Array.from(pages[last] + '\n\n' + s).length <= 610) pages[last] += '\n\n' + s
      else pages.push(s)
    }
  }
  return pages
}
export async function confirmNativeStageRevision(
  getWindow: () => BrowserWindow | null,
  entries: readonly string[],
  p: StageRevisionConfirmation,
  show: NativeShow
): Promise<boolean> {
  return reviewNativePages(
    getWindow,
    entries,
    revisionConfirmationPages(p),
    '核对正式稿修订',
    '不采用',
    '确认采用这个修订',
    show
  )
}
export function historyCopyPages(p: StageRevisionHistoryConfirmation): string[] {
  return confirmationPages([
    [
      '来源',
      '项目 ' +
        json(p.projectId) +
        '\n运行 ' +
        json(p.runId) +
        '\n节点 ' +
        json(p.nodeId) +
        '\n阶段 ' +
        json(p.stageKey) +
        '\n原任务 ' +
        json(p.sourceTaskId)
    ],
    [
      '绑定',
      '历史正式版本 ' +
        json(p.versionId) +
        '\n当前正式基版 ' +
        json(p.currentBaseVersionId) +
        '\n来源分支 ' +
        json(p.branchId) +
        '\n分支修订 ' +
        p.expectedRevision +
        '\n操作 ' +
        json(p.operationId)
    ],
    ['将复制的历史正文', value(p.content)],
    [
      '本次仅复制',
      '从所示历史正式稿建立一份新的独立试稿。不采用、不运行、不更改正式交付，不继承模型发送或对新分支的访问许可。'
    ]
  ])
}
export async function confirmNativeHistoryCopy(
  getWindow: () => BrowserWindow | null,
  entries: readonly string[],
  p: StageRevisionHistoryConfirmation,
  show: NativeShow
): Promise<boolean> {
  return reviewNativePages(
    getWindow,
    entries,
    historyCopyPages(p),
    '核对历史稿复制',
    '不复制',
    '确认复制为独立试稿',
    show
  )
}
async function reviewNativePages(
  getWindow: () => BrowserWindow | null,
  entries: readonly string[],
  pages: readonly string[],
  title: string,
  decline: string,
  accept: string,
  show: NativeShow
): Promise<boolean> {
  return nativeWorkspaceConfirmation(
    getWindow,
    entries,
    { title, message: title },
    async (w, opts) => {
      for (let i = 0; i < pages.length; i++) {
        if (opts.signal?.aborted) return { response: 0 }
        const final = i === pages.length - 1
        const reply = await show(w, {
          ...opts,
          message: title + '（' + (i + 1) + '/' + pages.length + '）',
          detail: pages[i],
          buttons: [decline, final ? accept : '已核对，继续'],
          defaultId: 0,
          cancelId: 0
        })
        if (reply.response !== 1 || opts.signal?.aborted) return { response: 0 }
      }
      return { response: 1 }
    }
  )
}
