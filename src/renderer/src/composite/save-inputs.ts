import { defineCompositeInputs, toCompositeInput, toPublicPortId, type CompositeInputDecisions, type InputPlanGraph } from '@shared/composite/input-plan'
import type { CompositeInput } from '@shared/composite/manifest'

export interface SaveInputChoices extends CompositeInputDecisions {
  internalPortKeys?: readonly string[]
}

export const targetKey = (target: CompositeInput['targets'][number]): string =>
  `${target.nodeId}:${target.portId}`

export function planSaveInputs(
  graph: InputPlanGraph,
  choices: SaveInputChoices,
  existing: readonly CompositeInput[] = []
): { plan: ReturnType<typeof defineCompositeInputs>; inputs: CompositeInput[] } {
  const retained = existing.flatMap((input) => {
    const targets = input.targets.filter((target) => !choices.internalPortKeys?.includes(targetKey(target)))
    return targets.length ? [{ ...input, ...choices.overrides?.[`existing:${input.id}`], targets }] : []
  })
  const claimed = new Set(retained.flatMap((input) => input.targets.map(targetKey)))
  const plan = defineCompositeInputs(graph, choices, claimed)
  const occupiedIds = new Set(existing.map((input) => input.id))
  const added = plan.inputs.flatMap((draft) => {
    const input = toCompositeInput(draft)
    const targets = input.targets.filter((target) => !claimed.has(targetKey(target)))
    if (!targets.length) return []
    const baseId = toPublicPortId(input.id)
    let id = baseId
    for (let index = 2; occupiedIds.has(id); index++) id = `${baseId}-${index}`
    occupiedIds.add(id)
    return [{ ...input, id, targets }]
  })
  return { plan, inputs: [...retained, ...added] }
}
