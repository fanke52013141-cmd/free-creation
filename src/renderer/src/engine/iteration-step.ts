import type { CanvasNode } from '@shared/types'
import type { ContractOutputs, NodeValuePacket } from '@shared/engine/inputs'
import { computeInputFingerprint } from '@shared/engine/input-fingerprint'
import { parseStoredNodeValue, type RawNodeOutputs } from '@shared/engine/values'
import { buildOutputPackets } from './contracts'

// 内部恢复记录，不扩展正常端口协议。摘要同时绑定本次输入、端口集合和输出内容，
// 只用于检测过期/残缺数据，不能代替媒体归属和类型校验。
type RecordedPacket = NodeValuePacket & { stepFingerprint?: string }

function stepFingerprint(nodeId: string, inputs: string, outputs: ContractOutputs): string {
  return computeInputFingerprint({
    contractVersion: 1,
    config: inputs,
    text: nodeId,
    sources: Object.keys(outputs)
      .sort()
      .map((portId) => ({
        nodeId,
        portId,
        value: outputs[portId]?.value
      }))
  })
}

export function checkpointIterationStep(
  nodeId: string,
  inputFingerprint: string,
  outputs: ContractOutputs
): ContractOutputs {
  const fingerprint = stepFingerprint(nodeId, inputFingerprint, outputs)
  const steps: Record<string, RecordedPacket> = {}
  for (const [port, packet] of Object.entries(outputs)) {
    if (packet) steps[port] = { ...packet, stepFingerprint: fingerprint }
  }
  return steps
}

export async function restoreIterationStep(
  projectId: string,
  node: CanvasNode,
  runId: string,
  inputFingerprint: string,
  previous: ContractOutputs
): Promise<ContractOutputs> {
  const invalid = new Error(
    '循环项已完成步骤的输入、输出或素材已变化，未自动重提，请核对后完整重跑'
  )
  if (!previous || typeof previous !== 'object' || !Object.keys(previous).length) throw invalid
  const expected = stepFingerprint(node.id, inputFingerprint, previous)
  const values: RawNodeOutputs = {}
  for (const [port, saved] of Object.entries(previous)) {
    const packet = saved as RecordedPacket | undefined
    if (
      !packet ||
      packet.source?.nodeId !== node.id ||
      packet.source.portId !== port ||
      packet.stepFingerprint !== expected
    )
      throw invalid
    const value = parseStoredNodeValue(JSON.stringify(packet.value))
    if (!value) throw invalid
    values[port] = value
  }
  const mediaValues = Object.values(values).filter((value) => value && 'mediaId' in value)
  if (mediaValues.length) {
    const response = await window.api.listMedia(projectId)
    if (
      !response.ok ||
      !mediaValues.every(
        (value) =>
          value &&
          'mediaId' in value &&
          response.data.some(
            (asset) =>
              asset.id === value.mediaId &&
              asset.kind === value.kind &&
              asset.path === value.mediaPath &&
              asset.mime === value.mime
          )
      )
    )
      throw invalid
  }
  const projected = buildOutputPackets(node, values, runId)
  if (
    projected.errors.length ||
    Object.entries(previous).some(
      ([id, packet]) => !packet || packet.type !== projected.value[id]?.type
    )
  )
    throw invalid
  return projected.value
}
