import type Database from 'better-sqlite3'
import { vi } from 'vitest'
import { FlowAssetStore } from '../src/main/agent-flow/asset-store'
import { FlowSkillStore } from '../src/main/agent-flow/skill-store'
import { hostedCommandInputs } from '../src/main/agent-flow/host-effective-input-plan'
import { FlowTaskStore } from '../src/main/agent-flow/task-store'
import { createAgentRuntime, type AgentModelPort } from '../src/main/agent-flow/runtime'
import { AgentRuntimeError } from '../src/shared/agent-flow/runtime-contracts'
import { projectSemanticRevision } from '../src/main/agent-flow/command-intent'
import {
  readFlowMcpToolMetadata,
  flowMcpRecipientFingerprint
} from '../src/main/agent-flow/flow-mcp-recipient'
import { PiCapabilityStore } from '../src/main/pi-capabilities/store'
import { digest } from '../src/main/pi-capabilities/errors'
import type { NodeExecuteCommand } from '../src/shared/agent-flow/commands'
import { mountedRecords, fixedTool, Project, Credential, hash } from './p4b2-support'
import { loopbackWitness, WitnessTool, WitnessToolName } from './p4b3a-loopback-witness'

export type Fixture = ReturnType<typeof mountedRecords>
export type LocalWitness = Awaited<ReturnType<typeof loopbackWitness>>
export const Audience = hash('5')
export const ServerId = fixedTool.recipient.connectionId

/** Start with the user-approved exact saved toolkit shape, not a model-provided URL. */
export function savedLoopbackFixture(local: LocalWitness, size = 1024) {
  return mountedRecords(size, (db) => {
    const pi = new PiCapabilityStore(db)
    pi.addServer(Project, {
      serverId: ServerId,
      name: 'QA-only inert recorder',
      transport: 'http',
      endpoint: local.endpoint,
      // Synthetic marker for checking it never appears on wire/options/schema.
      secret: Credential,
      tools: [],
      enabled: false
    })
    const toolHash = digest([ServerId, local.endpoint, null, WitnessTool])
    pi.changeServer(Project, ServerId, [{ ...WitnessTool, contentHash: toolHash }])
    pi.changeServer(Project, ServerId, true)
    const draft = {
      ...fixedTool,
      recipient: { ...fixedTool.recipient, toolName: WitnessToolName, toolHash }
    }
    const metadata = readFlowMcpToolMetadata(db, Project, draft)
    return {
      ...draft,
      recipient: {
        ...draft.recipient,
        recipientFingerprint: flowMcpRecipientFingerprint(metadata, Audience)
      }
    }
  })
}

type RuntimeOptions = Parameters<typeof createAgentRuntime>[0]
export function genericDispatchSpy() {
  return vi.fn<RuntimeOptions['tools']['execute']>(async () => {
    throw new AgentRuntimeError('QA_PUBLIC_PATH_SHOULD_NOT_FETCH_MCP', 'test-only-dispatch')
  })
}

export function runWithRealLangGraph(
  f: Fixture,
  injected: Partial<RuntimeOptions>,
  database: Database.Database = f.db,
  generic = genericDispatchSpy()
) {
  const store = new FlowTaskStore(database)
  const { snapshot } = store.read(f.thread)
  const assets = new FlowAssetStore(database, (id) => (id === Project ? f.file : null))
  const decide = vi.fn<AgentModelPort['decide']>(async (context) => {
    if (!context.receipts.length) return { kind: 'execute', targetNodeId: f.carrier }
    if (context.receipts[0]?.state === 'committed')
      return { kind: 'finish', outputs: context.receipts[0].outputRefs }
    return { kind: 'finish', outputs: [] }
  })
  const runtime = createAgentRuntime({
    snapshot,
    store,
    skills: new FlowSkillStore(database),
    model: { decide },
    tools: { execute: generic },
    scopedInput: { protocol: 'scoped-v2', inputPlan: f.plan, requestBudgetBytes: 16384 },
    resolveScopedOutput: (ref) => assets.resolveInputs(Project, [ref])[0]!.value,
    assertRevision(current) {
      if (current.semanticRevision !== projectSemanticRevision(f.file))
        throw new AgentRuntimeError('FLOW_REVISION_CONFLICT', 'qa-synthetic-main')
    },
    telemetry: () => void 0,
    ...injected
  })
  return { runtime, decide, generic, store, assets }
}

export function ordinaryCommand(
  f: Fixture,
  commandId = 'qa-public-should-not-dispatch-mcp'
): NodeExecuteCommand {
  const { snapshot } = f.taskStore.read(f.thread)
  const target = snapshot.targets.find(({ nodeId }) => nodeId === f.carrier)!
  return {
    schemaVersion: 1,
    kind: 'node.execute',
    commandId,
    projectId: Project,
    taskId: snapshot.taskId,
    agentNodeId: snapshot.agentNodeId,
    targetNodeId: f.carrier,
    contractVersion: 1,
    inputs: target.inputs,
    effectiveInputPlanHash: snapshot.effectiveInputPlan!.hash,
    routedInputEdgeIds: hostedCommandInputs(snapshot.effectiveInputPlan!, f.carrier)
      .routedInputEdgeIds,
    expectedSemanticRevision: snapshot.semanticRevision,
    traceId: snapshot.traceId,
    spanId: snapshot.spanId
  }
}

export const settle = (op: Promise<unknown>) => op.catch((error: unknown) => error)
