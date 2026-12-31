import { z } from "zod";
import { AgentFlowAssetRefSchema } from "./asset-ref";
const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-zA-Z0-9_.:-]+$/);
const nonnegative = z.number().int().nonnegative().safe();
const nodeIds = z
  .array(id)
  .max(64)
  .refine((ids) => new Set(ids).size === ids.length, "DUPLICATE_SCOPE");
/** Operation ID identifies reviewed refresh intent; it is NOT a service mutation envelope key. */
export const RefreshReferenceSchema = z
  .object({ projectId: id, coordinatorId: id, runId: id, operationId: id })
  .strict();
export const RefreshDiscoverInputSchema = RefreshReferenceSchema.omit({
  operationId: true,
}).strict();
export const RefreshHumanWaitSchema = z
  .object({
    nodeId: id,
    taskId: id,
    waitRevision: nonnegative.positive(),
  })
  .strict();
export const RefreshResumeInputSchema = RefreshReferenceSchema.extend(
  RefreshHumanWaitSchema.shape,
).strict();
export const RefreshPreviewInputSchema = RefreshReferenceSchema.extend({
  selectedNodeIds: z
    .array(id)
    .min(1)
    .max(64)
    .refine((ids) => new Set(ids).size === ids.length, "DUPLICATE_SCOPE"),
}).strict();
export const RefreshPlanSchema = z
  .object({
    selected: nodeIds,
    required: nodeIds,
    approvedCandidate: nodeIds,
    retainedStale: nodeIds,
    ready: nodeIds,
    skipped: nodeIds,
    reasons: z
      .array(
        z
          .object({
            nodeId: id,
            neededBy: id,
            reason: z.enum([
              "data",
              "selector",
              "condition",
              "otherwise",
              "review",
              "loop",
              "loop-member",
              "fixed-order",
            ]),
          })
          .strict(),
      )
      .max(8192),
    blockers: z
      .array(
        z
          .object({ nodeId: id, code: id, alternatives: nodeIds.optional() })
          .strict(),
      )
      .max(8192),
  })
  .strict();
export const RefreshBoundedQuoteSchema = z
  .object({
    kind: z.literal("bounded"),
    quoteId: id,
    currency: z.string().regex(/^[A-Z]{3}$/),
    maxMinorUnits: nonnegative,
    expiresAt: nonnegative,
  })
  .strict();
export const RefreshPublicQuoteSchema = z.union([
  z.object({ kind: z.literal("unknown") }).strict(),
  RefreshBoundedQuoteSchema,
]);
export const RefreshPreviewResultSchema = z
  .object({
    operationId: id,
    plan: RefreshPlanSchema,
    quote: RefreshBoundedQuoteSchema,
    expiresAt: nonnegative,
  })
  .strict();
const refreshResultFields = z
  .object({
    operationId: id,
    approvedNodeIds: nodeIds,
    completed: z
      .array(
        z
          .object({
            nodeId: id,
            taskId: id,
            outputRefs: z.array(AgentFlowAssetRefSchema).max(128),
          })
          .strict(),
      )
      .max(64),
    retainedStale: nodeIds,
    code: id.optional(),
  })
  .strict();
export const RefreshResultSchema = z.discriminatedUnion("state", [
  refreshResultFields
    .extend({
      state: z.enum(["completed", "partial", "cancelled", "recovery_required"]),
    })
    .strict(),
  refreshResultFields
    .extend({ state: z.literal("waiting"), humanWait: RefreshHumanWaitSchema })
    .strict(),
]);
export const RefreshInspectResultSchema = RefreshResultSchema.nullable();
const historicalInput = z.object({
  sourceStageNodeId: id,
  sourceStageKey: id,
  sourceNodeId: id,
  sourcePortId: id,
  previousVersionId: id,
  previousOrdinal: nonnegative.positive(),
});
// Exact two alternatives, both representable as strict JSON Schema for CLI and MCP.
// Unknown current version means the pair is omitted, never a wire undefined value.
const historicalVersionPair = z.union([
  historicalInput.extend({ currentVersionId: id, currentOrdinal: nonnegative.positive() }).strict(),
  historicalInput.strict(),
]);
export const RefreshStaleBindingSchema = z
  .object({
    nodeId: id,
    stageKey: id,
    oldOutputRefs: z.array(AgentFlowAssetRefSchema).max(128),
    inputs: z.array(historicalVersionPair).max(128),
  })
  .strict();
export const RefreshDiscoverResultSchema = z
  .object({
    selectiveRefreshNodeIds: nodeIds,
    staleStageBindings: z.array(RefreshStaleBindingSchema).max(64),
    receipt: RefreshInspectResultSchema,
    /** Current in-memory permission, not evidence of a human submission or a new grant. */
    resumeAvailable: z.boolean(),
  })
  .strict();
export type RefreshDiscoverInput = z.infer<typeof RefreshDiscoverInputSchema>;
export type RefreshDiscoverResult = z.infer<typeof RefreshDiscoverResultSchema>;
export type RefreshResumeInput = z.infer<typeof RefreshResumeInputSchema>;
export type RefreshStaleBinding = z.infer<typeof RefreshStaleBindingSchema>;
export type RefreshReference = z.infer<typeof RefreshReferenceSchema>;
export type RefreshPreviewInput = z.infer<typeof RefreshPreviewInputSchema>;
export type RefreshPlan = z.infer<typeof RefreshPlanSchema>;
export type RefreshBoundedQuote = z.infer<typeof RefreshBoundedQuoteSchema>;
export type RefreshPublicQuote = z.infer<typeof RefreshPublicQuoteSchema>;
export type RefreshPreviewResult = z.infer<typeof RefreshPreviewResultSchema>;
export type RefreshResult = z.infer<typeof RefreshResultSchema>;
export const RefreshActions = [
  "refreshPreview",
  "refreshApply",
  "refreshInspect",
  "refreshRecover",
  "refreshDiscover",
  "refreshResume",
] as const;
export type RefreshAction = (typeof RefreshActions)[number];
export function isRefreshAction(action: string): action is RefreshAction {
  return (RefreshActions as readonly string[]).includes(action);
}
