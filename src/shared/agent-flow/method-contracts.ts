import { z } from 'zod'
import { FlowGraphSchema } from './flow-graph'

export const SlotSchema = z
  .object({
    id: z.string().regex(/^s[0-9]{1,4}$/),
    field: z
      .string()
      .max(128)
      .regex(/^[a-zA-Z0-9_.]+$/),
    kind: z.enum(['text', 'model', 'method', 'field', 'condition', 'feature'])
  })
  .strict()
export type Slot = z.infer<typeof SlotSchema>
export const CapabilityPin = z
  .object({
    id: z.string().min(1).max(80),
    version: z.string().min(1).max(40),
    contractHash: z.string().regex(/^sha256:[a-f0-9]{64}$/)
  })
  .strict()
export const PackageSchema = z
  .object({
    format: z.literal('method-package-v1'),
    schemaVersion: z.literal(1),
    template: FlowGraphSchema,
    slots: z.array(SlotSchema).max(4096),
    capabilities: z.array(CapabilityPin).max(64),
    contentHash: z.string().regex(/^sha256:[a-f0-9]{64}$/)
  })
  .strict()
export type MethodPackage = z.infer<typeof PackageSchema>

const Id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_.:-]+$/)
export const MethodSelectionSchema = z
  .object({
    definitionId: Id,
    version: z.number().int().positive(),
    contentHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    coordinatorNodeId: Id.optional()
  })
  .strict()
export type MethodSelection = z.infer<typeof MethodSelectionSchema>
export const MethodStartSchema = MethodSelectionSchema.extend({
  projectId: Id,
  requestId: Id,
  traceId: Id,
  spanId: Id
}).strict()

export const MethodExportInputSchema = MethodSelectionSchema.omit({coordinatorNodeId:true}).extend({projectId:Id}).strict()
export const MethodImportInputSchema = z.object({
  projectId: Id, requestId: Id, methodPackage: PackageSchema,
  bindings: z.record(z.string().regex(/^s[0-9]{1,4}$/), z.union([
    z.string().max(8192), z.number().finite(), z.boolean(), z.null(),
    z.object({id:Id,version:Id,contentHash:z.string().regex(/^sha256:[a-f0-9]{64}$/),load:z.literal('required-core')}).strict()
  ]))
}).strict()

export type FlowMethodGuiRun = import('./desktop-tasks').FlowAgentRun & {methodVersion?:MethodSelection}

export const MethodInspectInputSchema = z.object({projectId: Id, methodPackage: PackageSchema}).strict()
export type MethodExportInput = z.infer<typeof MethodExportInputSchema>
export type MethodImportInput = z.infer<typeof MethodImportInputSchema>
export type MethodInspectInput = z.infer<typeof MethodInspectInputSchema>
export interface MethodChoice {id:string;label:string}
export interface MethodTargetOptions {
  agents:MethodChoice[]; processors:MethodChoice[]; features:MethodChoice[];
  methods:Array<MethodChoice & {pin:{id:string;version:string;contentHash:string;load:'required-core'}}>
}
export interface MethodInspectReply {methodPackage:MethodPackage; options:MethodTargetOptions}
