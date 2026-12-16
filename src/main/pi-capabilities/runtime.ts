import type { PiCapabilityBinding, PiCapabilityScope } from '../../shared/pi-capabilities'
export interface PiRunScope extends PiCapabilityScope {
  runId: string
  sessionId?: string
  signal: AbortSignal
}
export interface PiTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  execute: (args: Record<string, unknown>, signal: AbortSignal) => Promise<string>
}
export interface PiNodeTools {
  instructions: string
  assertActive?: () => void
  tools: PiTool[]
  close: () => Promise<void>
}
interface Broker {
  openNodeTools: (scope: PiRunScope, binding: PiCapabilityBinding) => Promise<PiNodeTools>
}
let current: Broker | undefined
export function registerPiBroker(broker: Broker): void {
  current = broker
}
export async function openNodeTools(
  scope: PiRunScope,
  binding: PiCapabilityBinding
): Promise<PiNodeTools> {
  if (!current) throw new Error('Pi 能力中心尚未就绪')
  return current.openNodeTools(scope, binding)
}
