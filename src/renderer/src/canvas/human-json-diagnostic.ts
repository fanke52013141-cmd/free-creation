function trailingCommaOffset(input: string): number | undefined {
  let quoted = false
  let escaped = false
  for (let index = 0; index < input.length; index += 1) {
    const character = input[index]
    if (quoted) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') quoted = false
    } else if (character === '"') {
      quoted = true
    } else if (character === ',') {
      let following = index + 1
      while (following < input.length && /[\t\r\n ]/.test(input[following])) following += 1
      if (input[following] === ']' || input[following] === '}') return index
    }
  }
  return undefined
}

/** Some engines omit the location on a trailing comma or abrupt end. Never echo JSON contents. */
export function humanJsonDiagnostic(input: string, error: unknown): string {
  const message = error instanceof SyntaxError ? error.message : ''
  const offsetMatch = /\bposition (\d+)/i.exec(message)
  const lineMatch = /\bline (\d+) column (\d+)/i.exec(message)
  const reportedOffset = offsetMatch ? Number(offsetMatch[1]) : undefined
  const position =
    reportedOffset !== undefined && reportedOffset <= input.length
      ? reportedOffset
      : trailingCommaOffset(input) ??
        (/\bunexpected end of (?:json input|data)\b/i.test(message) ? input.length : undefined)
  if (reportedOffset === undefined && lineMatch) {
    return `请检查第 ${Number(lineMatch[1])} 行、第 ${Number(lineMatch[2])} 列附近。`
  }
  if (position === undefined) return '请检查引号、括号或多余的逗号。'
  const lines = input.slice(0, position).split(/\r\n|[\r\n]/)
  return `请检查第 ${lines.length} 行、第 ${(lines.at(-1)?.length ?? 0) + 1} 列附近。`
}
