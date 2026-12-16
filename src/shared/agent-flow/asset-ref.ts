import { z } from 'zod'

/** Immutable asset reference shared by Graph, execution and IPC; no runtime imports. */
const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_.:-]+$/)
export const AgentFlowAssetRefSchema = z
  .object({
    assetId: id,
    versionId: id,
    sourceNodeId: id,
    sourcePortId: id
  })
  .strict()
export type AgentFlowAssetRef = z.infer<typeof AgentFlowAssetRefSchema>
