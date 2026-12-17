/**
 * Earlier canvas versions could archive a result without removing the live
 * value. Recognize only an idle card plus its exact upstream-rework snapshot.
 * A new success can legitimately return the same content.
 */
export function isLegacyArchivedExecutionResult(shape: {
  props: { exec?: string }
  meta?: { nodeResult?: unknown; archivedDeliveries?: unknown }
}): boolean {
  const result = shape.meta?.nodeResult
  const history = shape.meta?.archivedDeliveries
  if (
    shape.props.exec !== 'idle' || typeof result !== 'string' || !result.trim() ||
    typeof history !== 'string' || !history
  ) return false
  try {
    const items: unknown = JSON.parse(history)
    return Array.isArray(items) && items.slice(0, 10).some((item: unknown) =>
      !!item && typeof item === 'object' && 'reason' in item && item.reason === 'upstream-rework' &&
      'nodeResult' in item && item.nodeResult === result)
  } catch {
    return false
  }
}
