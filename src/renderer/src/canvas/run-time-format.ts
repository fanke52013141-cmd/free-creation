const localDiagnosticClock = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', second: '2-digit',
  fractionalSecondDigits: 3, hourCycle: 'h23'
})

/** Use the same local clock as the run list; keep UTC on the machine-readable attribute. */
export function formatRunDiagnosticTime(timestamp: string | undefined): string {
  const at = timestamp ? Date.parse(timestamp) : NaN
  return Number.isNaN(at) ? '时间未知' : localDiagnosticClock.format(at)
}
