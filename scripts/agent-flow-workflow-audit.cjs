// Every executor invocation has its own span, even if several invocations
// share a trace. A pause ends exactly one segment; it never finishes the task.
const ends = new Set([
  'workflow.waiting',
  'workflow.completed',
  'workflow.failed',
  'workflow.cancelled'
])

function auditWorkflowSegments(events) {
  const segments = new Map()
  let starts = 0
  let endings = 0
  let pauses = 0
  for (const event of events) {
    const start = event.event === 'workflow.started'
    if (!start && !ends.has(event.event)) continue
    const { traceId, spanId } = event
    const id = JSON.stringify([traceId, spanId])
    const segment = segments.get(id) ?? { traceId, spanId, starts: 0, endings: [], invalid: false }
    segments.set(id, segment)
    if (!traceId || !spanId || event.correlationMissing) segment.invalid = true
    if (start) {
      starts++
      segment.starts++
    } else {
      endings++
      segment.endings.push(event.event)
      if (event.event === 'workflow.waiting') {
        pauses++
        if (event.status !== undefined) segment.invalid = true
      }
    }
  }
  // Checking both directions also detects duplicate starts masked by an orphan ending.
  const unpaired = [...segments.values()].filter(
    (s) => s.invalid || s.starts !== 1 || s.endings.length !== 1
  )
  return { starts, endings, pauses, unpaired, ok: starts > 0 && unpaired.length === 0 }
}

module.exports = { auditWorkflowSegments }
