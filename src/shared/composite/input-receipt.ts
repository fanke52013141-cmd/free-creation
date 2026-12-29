/** Version the interpretation of stored port keys without changing the public run DTO. */
export type CompositeInputReceipt =
  | { format: 'missing' | 'invalid'; values: null }
  | { format: 'legacy' | 'instance-port-v1'; values: Record<string, unknown> }

function isMap(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function encodeCompositeInputReceipt(values: Record<string, unknown>): string {
  return JSON.stringify(['instance-port-v1', values])
}

export function decodeCompositeInputReceipt(raw: string | null): CompositeInputReceipt {
  if (raw === null) return { format: 'missing', values: null }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (isMap(parsed)) return { format: 'legacy', values: parsed }
    if (Array.isArray(parsed) && parsed.length === 2 && parsed[0] === 'instance-port-v1' && isMap(parsed[1]))
      return { format: 'instance-port-v1', values: parsed[1] }
  } catch { /* A corrupt receipt must never be recovered as an empty input. */ }
  return { format: 'invalid', values: null }
}

export function resolveCompositeReceiptKeys(
  receipt: CompositeInputReceipt, fixedIds: readonly string[]
): {ok:true; entries:Array<[string, unknown]>} | {ok:false; code:'INPUTS_NOT_RECORDED'|'INVALID_INPUT'} {
  if (receipt.values === null) return receipt.format === 'missing' && fixedIds.length === 0
    ? {ok:true, entries:[]} : {ok:false,code:'INPUTS_NOT_RECORDED'}
  const seen = new Set<string>()
  const entries: Array<[string, unknown]> = []
  for (const [key,value] of Object.entries(receipt.values)) {
    const ids = fixedIds.filter((id) => key === 'in-' + id || (receipt.format === 'legacy' && key === id))
    if (ids.length !== 1) return {ok:false,code:'INVALID_INPUT'}
    const canonical = 'in-' + ids[0]
    if (seen.has(canonical)) return {ok:false,code:'INVALID_INPUT'}
    seen.add(canonical)
    entries.push([canonical, value])
  }
  return {ok:true, entries}
}
