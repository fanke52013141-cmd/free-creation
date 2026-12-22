// Removed public feature: preserve the already-issued artifacts, not the ability to create/publish.
import { beforeAll, describe, expect, it } from 'vitest'
import { ACTIVE_NODE_TYPE_IDS, LEGACY_NODE_TYPE_IDS } from '@shared/types'
import { ACCESS_OPERATIONS } from '@shared/agent-access/registry'
import { DesktopRequestSchema } from '@shared/agent-access/desktop'
import { GraphPatchOpsSchema } from '@shared/agent-access/graph-ops'
import { nodeContract } from '@shared/agent-access/node-contracts'
import { getExecutor } from '@shared/engine/executors'
import { activeNodeTypes, getNodeType } from '@renderer/nodes/registry'
import { registerAllNodeTypes } from './helpers/registerNodes'

beforeAll(registerAllNodeTypes)

describe('retired director node', () => {
  it('is absent from the user palette, agent contract and graph creation', () => {
    expect(ACTIVE_NODE_TYPE_IDS).not.toContain('director')
    expect(activeNodeTypes().map((s) => s.type)).not.toContain('director')
    expect(nodeContract('director')).toBeNull()
    expect(GraphPatchOpsSchema.safeParse([{action:'node.create', nodeType:'director', x:0, y:0}]).success).toBe(false)
  })

  it.each(['prepare','status','continue'])('does not advertise or dispatch director.publish.%s', (name) => {
    expect(Object.hasOwn(ACCESS_OPERATIONS, 'director.publish.' + name)).toBe(false)
  })

  it('rejects retired private desktop actions while ordinary publishing remains available', () => {
    const base = { requestId: '00000000-0000-4000-8000-000000000001', expiresAt: 10, projectId: 'proj1' }
    expect(DesktopRequestSchema.safeParse({ ...base, action: 'flush' }).success).toBe(true)
    for (const action of ['publish-authorize', 'director-publish'])
      expect(DesktopRequestSchema.safeParse({ ...base, action }).success).toBe(false)
    expect(Object.hasOwn(ACCESS_OPERATIONS, 'composite.publish')).toBe(true)
    expect(Object.hasOwn(ACCESS_OPERATIONS, 'flowDefinition.publish')).toBe(true)
  })

  it('does not register any director renderer, ports or executor', () => {
    expect(LEGACY_NODE_TYPE_IDS).toContain('director')
    expect(getNodeType('director')).toBeUndefined()
    expect(getExecutor('director')).toBeUndefined()
  })

  it.each(['video-clay','video-depth'])('retains independent tool %s', (type) => {
    expect(ACTIVE_NODE_TYPE_IDS).toContain(type)
    expect(GraphPatchOpsSchema.safeParse([{action:'node.create', nodeType:type, x:0, y:0}]).success).toBe(true)
    expect(nodeContract(type)?.ports.in.some((port) => port.type === 'video')).toBe(true)
    expect(typeof getExecutor(type)).toBe('function')
  })
})
