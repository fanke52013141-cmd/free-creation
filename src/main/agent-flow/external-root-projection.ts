import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import type {
  FlowAgentReply,
  FlowAgentRun,
  FlowAgentView
} from '../../shared/agent-flow/desktop-tasks'
import {
  rootIdentityMatches,
  savedRootMatches,
  type ExternalRootProjection
} from '../../shared/agent-flow/external-root-projection'
import type { ProjectFile } from '../../shared/types'
import { projectSemanticRevision } from './command-intent'

type Ports = {
  run: (query: FlowAgentRun) => Promise<FlowAgentReply>
  inspect: (query: { projectId: string; nodeId: string }) => FlowAgentView | null
  file: (id: string) => ProjectFile | null
  active: (id: string) => boolean
  send: (receipt: ExternalRootProjection) => void
  /** Cheap file identity avoids a full snapshot parse on every poll. */
  revisionStamp: (id: string) => string | undefined
  wait?: () => Promise<void>
  timeoutMs?: number
}

export async function runWithRootReadback(input: FlowAgentRun, p: Ports): Promise<FlowAgentReply> {
  const before = p.file(input.projectId)
  const revision = before ? projectSemanticRevision(before) : undefined
  const receipt = await p.run(input)
  if (receipt.historicalReplay || receipt.task.state !== 'completed') return receipt
  const unconfirmed = (): never => {
    throw new AgentRuntimeError('FLOW_PUBLICATION_UNCONFIRMED', 'publication')
  }
  if (!revision || !p.active(input.projectId) || !rootIdentityMatches(p.inspect(input), receipt))
    return unconfirmed()
  const isSaved = (): boolean => {
    const file = p.file(input.projectId)
    if (!file || projectSemanticRevision(file) !== revision) return unconfirmed()
    const s = (
      file.tldrawSnapshot as {
        store?: Record<string, { props?: { nodeType?: string }; meta?: Record<string, unknown> }>
      }
    )?.store?.[input.nodeId]
    if (s?.props?.nodeType !== 'agent') return unconfirmed()
    return savedRootMatches(s.meta, receipt)
  }
  // From here the host has already committed. Transport failures are unknown outcomes, never safe reruns.
  try {
    let stamp = p.revisionStamp(input.projectId)
    if (isSaved()) return receipt
    p.send({
      kind: 'external-root-receipt',
      projectId: input.projectId,
      nodeId: input.nodeId,
      taskId: receipt.task.taskId,
      semanticRevision: revision,
      traceId: input.traceId,
      spanId: input.spanId,
      receipt
    })
    const until = Date.now() + (p.timeoutMs ?? 10000)
    do {
      if (!p.active(input.projectId) || !rootIdentityMatches(p.inspect(input), receipt))
        return unconfirmed()
      const next = p.revisionStamp(input.projectId)
      if (next === undefined || next !== stamp) {
        stamp = next
        if (isSaved()) return receipt
      }
      await (p.wait?.() ?? new Promise<void>((resolve) => setTimeout(resolve, 100)))
    } while (Date.now() < until)
    // Some filesystems coarsen timestamps: always make a final full read.
    if (p.active(input.projectId) && rootIdentityMatches(p.inspect(input), receipt) && isSaved())
      return receipt
    return unconfirmed()
  } catch {
    return unconfirmed()
  }
}
