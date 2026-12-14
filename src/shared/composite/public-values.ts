import { z } from 'zod'
import type { NodeValue } from '../engine/values'
import { validateNodeSchema } from '../node-schemas'
import type { CompositeInput, CompositePort } from './manifest'

const jsonValue = z.json()
const openJson = { id: 'json.any', version: 1 } as const

/** Do not let JSON.stringify silently turn undefined/NaN or non-JSON structures into other values. */
export function validCompositeJson(port: Pick<CompositePort, 'schemaRef'>, value: unknown): boolean {
  try {
    return jsonValue.safeParse(value).success &&
      validateNodeSchema(port.schemaRef ?? openJson, value).ok
  } catch {
    // A local IPC caller may pass a circular object, unlike a JSON CLI client.
    return false
  }
}

export function compositeDefaultInputValue(
  input: Pick<CompositeInput, 'type' | 'schemaRef' | 'defaultValue'>
): NodeValue | null {
  const value = input.defaultValue
  if (
    (input.type === 'text' || input.type === 'markdown') &&
    typeof value === 'string' &&
    value.trim()
  ) return { kind: input.type, text: value }
  if (input.type === 'json' && validCompositeJson(input, value))
    return { kind: 'json', data: value }
  // Defaults are literal values, not media references or automatic string coercions.
  return null
}
