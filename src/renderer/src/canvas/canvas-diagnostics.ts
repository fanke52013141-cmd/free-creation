import { DiagnosticsProducer, newProducerId, newTraceId, newSpanId } from '@shared/observability'
import { emitDiagnosticsEvent } from '../engine/diagnosticsReporter'
const producer = new DiagnosticsProducer({
  process: 'renderer',
  producerId: newProducerId('renderer')
})
export function reportCanvasFailure(
  projectId: string,
  phase: string,
  run?: { traceId: string; runId: string; nodeId: string }
): void {
  const event = producer.build(
    'project.canvas_failed',
    undefined,
    '画布数据操作失败',
    { projectId, traceId: newTraceId(), spanId: newSpanId(), ...run },
    { status: 'failed' }
  )
  emitDiagnosticsEvent(event ? { ...event, phase } : null)
}

export async function traceFlowExpansion(
  projectId: string,
  entryId: string,
  expand: () => Promise<'success' | 'cancelled' | 'failed'>
): Promise<void> {
  const context = { projectId, traceId: newTraceId(), spanId: newSpanId() }
  function report(status: 'started' | 'success' | 'cancelled' | 'failed'): void {
    try {
      const stage = status === 'success' || status === 'cancelled' ? 'completed' : status
      emitDiagnosticsEvent(producer.build(`composite.expand.${stage}`, undefined, '铺开节点流', context, {
        attributes: { entryId, phase: 'canvas-apply', operation: 'expand' },
        ...(status === 'started' ? {} : { status })
      }))
    } catch {
      // Diagnostics are best effort and must not affect the canvas.
    }
  }
  report('started')
  let status: 'success' | 'cancelled' | 'failed' = 'failed'
  try {
    status = await expand()
  } finally {
    report(status)
  }
}
