import { describe, expect, it } from 'vitest'
import { humanJsonDiagnostic } from '../src/renderer/src/canvas/human-json-diagnostic'

describe('human JSON delivery diagnostics', () => {
  it('finds trailing comma locations without an engine offset', () => {
    const error = new SyntaxError('Unexpected token')
    expect(humanJsonDiagnostic('[1,]', error)).toContain('第 1 行、第 3 列')
    expect(humanJsonDiagnostic('{\r\n"a": 1,\r\n}', error)).toContain('第 2 行、第 7 列')
  })

  it('uses precise runtime offsets and never repeats document material', () => {
    const error = new SyntaxError('Unexpected escape at position 6: internal sample')
    expect(humanJsonDiagnostic('[1,\n \u00a8%]', error)).toBe('请检查第 2 行、第 3 列附近。')
    expect(humanJsonDiagnostic('for test only', new SyntaxError('at line 3 column 2'))).toContain(
      '第 3 行、第 2 列'
    )
  })

  it('ignores comma-like characters inside escaped strings', () => {
    const input = '["text \\" and ,]", then]'
    expect(humanJsonDiagnostic(input, new SyntaxError('Unknown syntax error'))).toBe(
      '请检查引号、括号或多余的逗号。'
    )
  })

  it('can point to a known abrupt end but avoids inventing another position', () => {
    expect(humanJsonDiagnostic('[\n  1', new SyntaxError('Unexpected end of JSON input'))).toBe(
      '请检查第 2 行、第 4 列附近。'
    )
    expect(humanJsonDiagnostic('[xyz]', new SyntaxError('At position 1000'))).toBe(
      '请检查引号、括号或多余的逗号。'
    )
  })
})
