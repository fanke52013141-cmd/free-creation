// QA-only model availability fault controller. Never modifies the flow ledger,
// renderer, receipts, provider responses or production authorization.
import assert from 'node:assert/strict'
import type { SqliteModelHost } from '../../../src/main/model-host/sqlite-model-host'
import type Database from 'better-sqlite3'

export interface RoundCommand {
  task_id: string
  command_id: string
  state: string
  admitted: number
  receipt_json: string
  run_id: string
}

export function readRoundCommands(
  db: Database.Database,
  projectId: string,
  nodeId: string
): RoundCommand[] {
  return db
    .prepare(
      'SELECT task_id,command_id,state,admitted,receipt_json,run_id FROM flow_commands WHERE project_id=? AND target_node_id=? ORDER BY rowid'
    )
    .all(projectId, nodeId) as RoundCommand[]
}

export async function createRoundBindingFixture(
  host: SqliteModelHost,
  db: Database.Database,
  projectId: string,
  endpoint: string
) {
  const target = new URL(endpoint)
  assert.equal(target.protocol, 'http:')
  assert.equal(target.hostname, '127.0.0.1')
  assert.ok(
    target.port &&
      target.pathname === '/v1' &&
      !target.username &&
      !target.password &&
      !target.search &&
      !target.hash
  )
  const connectionId = 'e6-local-image-fixture',
    modelDefinitionId = 'e6-local-image-definition'
  const option = {
    featureKey: 'image.generate',
    operation: 'image.generate' as const,
    connectionId,
    modelDefinitionId
  }
  await host.saveConnection({
    id: connectionId,
    name: 'E6 isolated image fixture',
    protocol: 'openai-compatible',
    baseUrl: endpoint,
    apiKey: 'synthetic-test-credential-only'
  })
  host.saveModel({
    id: modelDefinitionId,
    connectionId,
    name: 'E6 local 1K fixture',
    modelId: 'gpt-image-1',
    capabilities: [
      {
        operation: 'image.generate',
        asynchronous: false,
        streaming: false,
        acceptedAssetKinds: [],
        producedAssetKinds: ['image'],
        controls: {}
      }
    ]
  })
  // As with the existing dedicated Agent fixture, this marks the synthetic
  // service configuration only, not validation of a real model/provider.
  const ts = new Date().toISOString()
  await host.saveValidation({ ...option, status: 'verified', checkedAt: ts, verifiedAt: ts })
  assert.equal(await host.getBinding(option.featureKey), null)
  const get = host.getBinding.bind(host)
  let active: { id: string; reverse: boolean; transition?: string } | undefined
  const set = (enabled: boolean) => host.saveBinding({ ...option, enabled })
  // Use genuine model-settings reads and writes. The event scheduler changes
  // one availability setting only after the FIRST round's durable receipt.
  // No returned resolution is fabricated, and a failed or unadmitted command
  // cannot trigger the transition.
  host.getBinding = async (feature) => {
    if (feature === option.featureKey && active && !active.transition) {
      const first = readRoundCommands(db, projectId, active.id)[0]
      const expected = active.reverse ? 'committed' : 'skipped'
      if (first?.state === expected && first.admitted === 1) {
        const receipt = JSON.parse(first.receipt_json)
        assert.equal(receipt.state, expected)
        assert.equal(receipt.commandId, first.command_id)
        assert.equal(receipt.taskId, first.task_id)
        assert.equal(receipt.runId, first.run_id)
        if (!active.reverse) {
          assert.equal(receipt.code, 'FLOW_EXECUTION_SKIPPED')
          assert.deepEqual(receipt.outputRefs, [])
        } else assert.equal(receipt.outputRefs.length, 1)
        set(!active.reverse)
        active.transition = first.command_id
      }
    }
    return get(feature)
  }
  return {
    arm(nodeId: string, reverse: boolean): void {
      assert.equal(active, undefined)
      assert.deepEqual(readRoundCommands(db, projectId, nodeId), [])
      set(reverse)
      active = { id: nodeId, reverse }
    },
    finish(): string {
      assert.ok(active?.transition, 'E6_MODEL_BINDING_NOT_TRANSITIONED')
      const commandId = active.transition
      active = undefined
      set(false)
      return commandId
    },
    cleanup(): void {
      active = undefined
      host.getBinding = get
      set(false)
    }
  }
}
