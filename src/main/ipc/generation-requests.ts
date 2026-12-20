import type { IpcMainInvokeEvent, WebContents } from 'electron'
import { GatewayError } from '../gateway/factory'
import { cancelPendingGenerationRequestsForSender, withPendingGenerationRequest } from '../gateway/generation-admission'

const boundSenders = new WeakSet<WebContents>()

/** Pending media requests belong to their renderer. Closing it cannot leave
 * unsent jobs that later spend credits. Once admitted, normal receipt/recovery
 * handles the request; the pending cancellation API does not interrupt it. */
export async function runGenerationRequest<T>(
  event: IpcMainInvokeEvent,
  requestId: string | undefined,
  work: (signal?: AbortSignal) => Promise<T>
): Promise<T> {
  if (requestId === undefined) return work()
  const { sender, senderFrame } = event
  if (!senderFrame || senderFrame !== sender.mainFrame || sender.isDestroyed())
    throw new GatewayError('GATEWAY_FRAME_REJECTED', '当前页面不能排队生成')
  const id = sender.id
  if (!boundSenders.has(sender)) {
    boundSenders.add(sender)
    const stop = (): void => { cancelPendingGenerationRequestsForSender(id) }
    sender.once('destroyed', stop)
    sender.on('render-process-gone', stop)
    sender.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
      if (isMainFrame && !isSameDocument) stop()
    })
  }
  return withPendingGenerationRequest(id, requestId, work)
}
