import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'

const descriptorFields = {
  instanceId: z.string().uuid(),
  dataStoreId: z.string().uuid(),
  token: z.string().regex(/^[a-f0-9]{64}$/),
  endpoint: z.string().min(1).max(250),
  appVersion: z.string().max(80),
  pid: z.number().int().positive()
}

export const ConnectionDescriptorSchema = z.object({
  apiVersion: z.literal(1),
  ...descriptorFields
}).strict()
export type ConnectionDescriptor = z.infer<typeof ConnectionDescriptorSchema>

/** A separate strictly versioned profile; neither release treats the other's file as its own. */
export const CommercialConnectionDescriptorSchema = z.object({
  apiVersion: z.literal(2),
  profile: z.literal('commercial-offline'),
  ...descriptorFields
}).strict()
export type CommercialConnectionDescriptor = z.infer<typeof CommercialConnectionDescriptorSchema>

const InstanceIdSchema = z.string().uuid()
export function commercialLocalEndpoint(instanceId: string): string {
  InstanceIdSchema.parse(instanceId)
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\canvas-studio-commercial-agent-${instanceId}`
    : join(tmpdir(), `fc-paid-${process.getuid?.() ?? 'local'}-${instanceId}.sock`)
}
