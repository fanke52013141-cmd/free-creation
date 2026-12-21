import { generationAdmission } from '../gateway/generation-admission'
import type { AgentModelPort } from './runtime'

/** The resolved connection, not a model label or diagnostic alias, shares the gateway pool.
 * The model returns a proposed action: execution, human decisions and graph waits remain
 * outside this slot. No request, options, tool or argument is altered. */
export function admitAgentModel(
  port: Required<AgentModelPort>,
  projectId: string,
  providerId: string
): Required<AgentModelPort> {
  const run = <T>(signal: AbortSignal, request: () => Promise<T>): Promise<T> =>
    generationAdmission.run({ projectId, providerId, signal }, request)
  return {
    review: (input, signal) => run(signal, () => port.review(input, signal)),
    build: (input, signal) => run(signal, () => port.build(input, signal)),
    coordinate: (input, signal) => run(signal, () => port.coordinate(input, signal)),
    decide: (input, signal) => run(signal, () => port.decide(input, signal)),
    discuss: (goal, history, message, signal, draft) =>
      run(signal, () => port.discuss(goal, history, message, signal, draft)),
    discussScoped: (input, signal) => run(signal, () => port.discussScoped(input, signal))
  }
}
