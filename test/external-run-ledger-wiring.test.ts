import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { closeDb, getDb } from '../src/main/store/db'
import { createProject } from '../src/main/store/projects.repo'
import { createExternalRun } from '../src/main/agent-access/runs'
import {
  createExternalRunPlan,
  readRunRecoverySnapshot
} from '../src/main/agent-access/run-recovery-store'
import { withGenerationReceipt } from '../src/main/gateway/generation-receipts'
import { withExternalRunGateway } from '../src/renderer/src/engine/recipeGateway'
import type { ImageGenerateInput } from '../src/shared/contracts'
import type { MediaAsset, ProviderConfig } from '../src/shared/types'
import type { GatewayClient } from '../src/shared/engine/gateway-client'

const prevDataDir = process.env.CANVAS_DATA_DIR
let root: string
let projectId: string
const provider: ProviderConfig = {
  id: 'provider-1',
  name: 'Test',
  specId: 'toapis',
  baseURL: 'https://toapis.example/v1',
  apiKey: 'secret-key',
  headers: {},
  models: [],
  createdAt: 0
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cs-ledger-wiring-'))
  process.env.CANVAS_DATA_DIR = root
  projectId = createProject('断点接线').id
})

afterEach(() => {
  closeDb()
  if (prevDataDir === undefined) delete process.env.CANVAS_DATA_DIR
  else process.env.CANVAS_DATA_DIR = prevDataDir
  rmSync(root, { recursive: true, force: true })
})

function inputFor(taskId: string): ImageGenerateInput {
  return {
    projectId,
    providerId: provider.id,
    modelId: 'gpt-image-2',
    prompt: 'private prompt must never be stored in the ledger',
    config: {},
    generation: { nodeId: 'node-1', externalTaskId: taskId }
  }
}

describe('main gateway ledger hooks and renderer scope propagation', () => {
  it('records dispatching -> submitted -> succeeded with the original supplier task id', async () => {
    const run = createExternalRun({ projectId, mode: 'single', nodeIds: ['node-1'] })
    createExternalRunPlan(run.id, projectId, 1, 'single', [
      { nodeId: 'node-1', nodeType: 'image-gen' }
    ])
    const asset: MediaAsset = {
      id: 'media-1',
      kind: 'image',
      mime: 'image/png',
      path: `projects/${projectId}/media/a.png`,
      sizeBytes: 3,
      createdAt: Date.now()
    }
    let duringSubmit: unknown
    const result = await withGenerationReceipt('image.generate', inputFor(run.id), provider, async (journal) => {
      journal?.reserve()
      expect(readRunRecoverySnapshot(run.id)?.steps[0].status).toBe('dispatching')
      journal?.accepted({ taskId: 'remote-1' })
      duringSubmit = readRunRecoverySnapshot(run.id)?.steps[0]
      return asset
    })
    expect(result).toEqual(asset)
    expect(duringSubmit).toMatchObject({
      status: 'submitted',
      calls: [{ status: 'submitted', provider_task_id: 'remote-1' }]
    })
    const settled = readRunRecoverySnapshot(run.id)?.steps[0]
    expect(settled).toMatchObject({
      status: 'succeeded',
      error_code: null,
      calls: [{ status: 'succeeded', provider_task_id: 'remote-1' }]
    })
    expect(JSON.stringify(settled)).not.toContain('private prompt')
    expect(JSON.stringify(settled)).not.toContain('secret-key')
    expect(JSON.stringify(settled)).not.toContain('https://')
  })

  it('keeps the call unknown when a reserved request loses its outcome before any receipt', async () => {
    const run = createExternalRun({ projectId, mode: 'single', nodeIds: ['node-1'] })
    createExternalRunPlan(run.id, projectId, 1, 'single', [
      { nodeId: 'node-1', nodeType: 'image-gen' }
    ])
    await expect(
      withGenerationReceipt('image.generate', inputFor(run.id), provider, async (journal) => {
        journal?.reserve()
        throw new Error('network connection reset')
      })
    ).rejects.toMatchObject({ code: 'TASK_OUTCOME_UNKNOWN' })
    const snapshot = readRunRecoverySnapshot(run.id)
    expect(snapshot?.steps[0]).toMatchObject({ status: 'unknown', error_code: 'TASK_OUTCOME_UNKNOWN' })
    expect(snapshot?.steps[0].calls[0]).toMatchObject({
      status: 'unknown',
      provider_task_id: null
    })
    expect(getDb().prepare('SELECT status FROM tasks WHERE project_id=?').get(projectId)).toEqual({
      status: 'submitted'
    })
  })

  it('refuses to submit a paid request when the external run is no longer active', async () => {
    const run = createExternalRun({ projectId, mode: 'single', nodeIds: ['node-1'] })
    createExternalRunPlan(run.id, projectId, 1, 'single', [
      { nodeId: 'node-1', nodeType: 'image-gen' }
    ])
    getDb().prepare("UPDATE external_runs SET status='failed' WHERE id=?").run(run.id)
    const execute = async () => {
      throw new Error('must not run')
    }
    await expect(
      withGenerationReceipt('image.generate', inputFor(run.id), provider, async (journal) => {
        journal?.reserve()
        return execute()
      })
    ).rejects.toMatchObject({ code: 'GENERATION_REJECTED' })
  })

  it('injects the external task id only into tracked generation gateway methods', async () => {
    const calls: Array<{ method: string; input: unknown }> = []
    const gateway = {
      imageGenerate: async (input: unknown) => {
        calls.push({ method: 'imageGenerate', input })
        return { ok: true }
      },
      imageEdit: async (input: unknown) => {
        calls.push({ method: 'imageEdit', input })
        return { ok: true }
      },
      speechGenerate: async (input: unknown) => {
        calls.push({ method: 'speechGenerate', input })
        return { ok: true }
      },
      videoSubmit: async (input: unknown) => {
        calls.push({ method: 'videoSubmit', input })
        return { ok: true }
      },
      videoTask: async (input: unknown) => {
        calls.push({ method: 'videoTask', input })
        return { ok: true }
      },
      audioGenerate: async (input: unknown) => {
        calls.push({ method: 'audioGenerate', input })
        return { ok: true }
      }
    } as unknown as GatewayClient

    const scoped = withExternalRunGateway(gateway, 'run-123')
    await scoped.imageGenerate({ prompt: 'p', generation: { nodeId: 'n' } } as never)
    await scoped.imageEdit({ prompt: 'p', generation: { nodeId: 'n' } } as never)
    await scoped.speechGenerate({ text: 't', generation: { nodeId: 'n' } } as never)
    await scoped.videoSubmit({ prompt: 'v', externalTaskId: 'old' } as never)
    await scoped.videoTask('task-1')
    await scoped.audioGenerate({ text: 't', generation: { nodeId: 'n' } } as never)
    expect(calls).toEqual([
      {
        method: 'imageGenerate',
        input: { prompt: 'p', generation: { nodeId: 'n', externalTaskId: 'run-123' } }
      },
      {
        method: 'imageEdit',
        input: { prompt: 'p', generation: { nodeId: 'n', externalTaskId: 'run-123' } }
      },
      {
        method: 'speechGenerate',
        input: { text: 't', generation: { nodeId: 'n', externalTaskId: 'run-123' } }
      },
      { method: 'videoSubmit', input: { prompt: 'v', externalTaskId: 'run-123' } },
      { method: 'videoTask', input: 'task-1' },
      { method: 'audioGenerate', input: { text: 't', generation: { nodeId: 'n' } } }
    ])
    // Without an external run, the original gateway object is returned untouched.
    expect(withExternalRunGateway(gateway, undefined)).toBe(gateway)
  })
})
