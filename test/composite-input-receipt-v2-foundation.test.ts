import { describe, expect, it } from 'vitest'
import { decodeCompositeInputReceipt, encodeCompositeInputReceipt, resolveCompositeReceiptKeys } from '../src/shared/composite/input-receipt'
import { preflightCompositeRequiredInputs } from '../src/shared/composite/runtime'
import type { CompositeManifest } from '../src/shared/composite/manifest'
const fixed = (ids: string[]) => ({inputs:ids.map((id) => ({id,label:id,required:false,cardinality:'one',type:'text'}))}) as CompositeManifest
describe('I08 frozen input receipts', () => {
  it('rejects bare keys on newly submitted input but accepts exact instance key', () => {
    expect(preflightCompositeRequiredInputs(fixed(['x']), new Map([['x', []]]))).toEqual([expect.objectContaining({code:'INPUT_PORT_UNKNOWN'})])
    expect(preflightCompositeRequiredInputs(fixed(['x']), new Map([['in-x', []]]))).toEqual([])
  })
  it('valid empty, absent and corrupt cannot become interchangeable across restart', () => {
    expect(resolveCompositeReceiptKeys(decodeCompositeInputReceipt('{}'),['x'])).toEqual({ok:true, entries:[]})
    expect(resolveCompositeReceiptKeys(decodeCompositeInputReceipt(null),['x'])).toEqual({ok:false,code:'INPUTS_NOT_RECORDED'})
    expect(resolveCompositeReceiptKeys(decodeCompositeInputReceipt(null),[])).toEqual({ok:true,entries:[]})
    expect(resolveCompositeReceiptKeys(decodeCompositeInputReceipt('[]'),[]).ok).toBe(false)
  })
  it('normalizes only unambiguous legacy keys; rejects collisions regardless of order', () => {
    const old = (values: object, ids: string[]) => resolveCompositeReceiptKeys(decodeCompositeInputReceipt(JSON.stringify(values)),ids)
    expect(old({x:0},['x'])).toEqual({ok:true,entries:[['in-x',0]]})
    expect(old({'in-x':1},['x','in-x']).ok).toBe(false)
    expect(old({x:0,'in-x':1},['x']).ok).toBe(false)
    expect(old({'in-x':1,x:0},['x']).ok).toBe(false)
    expect(old({y:1},['x']).ok).toBe(false)
  })
  it('new process reads tagged overlapping canonical keys unambiguously and does not reinterpret a bare key', () => {
    expect(resolveCompositeReceiptKeys(decodeCompositeInputReceipt(encodeCompositeInputReceipt({'in-x':0,'in-in-x':1})),['x','in-x'])).toEqual({ok:true,entries:[['in-x',0],['in-in-x',1]]})
    expect(resolveCompositeReceiptKeys(decodeCompositeInputReceipt(encodeCompositeInputReceipt({x:5})),['x']).ok).toBe(false)
  })
})
