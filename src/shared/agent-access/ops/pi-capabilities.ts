import { z } from 'zod'
import {
  PiCapabilityBindingSchema,
  PiCapabilityScopeSchema,
  PiExternalMutationSchema
} from '../../pi-capabilities'

const catalog = z
  .object({
    binding: PiCapabilityBindingSchema,
    skills: z
      .array(
        z
          .object({
            id: z.string(),
            version: z.string(),
            name: z.string(),
            contentHash: z.string(),
            enabled: z.boolean(),
            trusted: z.boolean(),
            installed: z.boolean(),
            resourceCount: z.number().int().nonnegative()
          })
          .strict()
      )
      .max(64),
    servers: z
      .array(
        z
          .object({
            serverId: z.string(),
            name: z.string(),
            transport: z.enum(['http', 'stdio']),
            enabled: z.boolean(),
            tools: z.array(z.object({ name: z.string(), contentHash: z.string() }).strict()).max(64)
          })
          .strict()
      )
      .max(16)
  })
  .strict()

export const PI_CAPABILITY_OPERATIONS = {
  'pi.capability.list': {
    effect: 'read',
    idempotent: true,
    destructive: false,
    cost: 'none',
    description:
      '列出正在打开项目内已保存 AI 对话或 AI 处理节点的本机能力授权、技能与工具固定版本；不返回指令、资源内容、地址或密钥。',
    input: PiCapabilityScopeSchema
  },
  'pi.capability.configure': {
    effect: 'write',
    idempotent: false,
    destructive: true,
    cost: 'none',
    interactive: true,
    openWorld: true,
    description:
      '由用户在桌面确认项目内的安装、启停、测试、移除或节点授权。仅 test-server 可联网且需 confirmNetwork=true；本机脚本只能经原生选择框加入，密钥仅限桌面输入。grant 后仍需用 graph.patch 保存同一 piCapabilities 引用，工具调用逐次确认。',
    input: z
      .object({
        projectId: PiCapabilityScopeSchema.shape.projectId,
        request: PiExternalMutationSchema,
        confirmNetwork: z.boolean().optional()
      })
      .strict()
  }
} as const
export const PI_CAPABILITY_OUTPUTS = {
  'pi.capability.list': catalog,
  'pi.capability.configure': catalog
} as const
