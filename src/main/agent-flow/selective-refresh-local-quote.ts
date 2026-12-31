import { createHash } from "node:crypto";
import type { CapabilityRef } from "../../shared/agent-flow/capability-catalog";
import { HumanTaskNodeConfigSchema } from "../../shared/agent-flow/node-contracts";
import { canonicalFlowJson } from "../../shared/agent-flow/semantic-revision";
import type {
  RefreshPlan,
  RefreshPublicQuote,
  RefreshReference,
} from "../../shared/agent-flow/selective-refresh-transport";
/** From the saved project and exact current coordinator run; never from a wire payload. */
export interface LocalRefreshQuoteFacts {
  projectId: string;
  coordinatorId: string;
  runId: string;
  scopeRevision: string;
  nodes: Array<{
    nodeId: string;
    kind: string;
    capability: string | undefined;
    capabilityRef?: CapabilityRef;
    physicalType: string | undefined;
    contractVersion: number | undefined;
    physicalConfig: unknown;
    snapshotType: string | undefined;
    snapshotConfig: unknown;
    /** Proven by the actual main-owned C4 graph and saved physical node validator. */
    supportedLocalHumanText?: boolean;
  }>;
}
const unknown = (): RefreshPublicQuote => ({ kind: "unknown" });
function config(raw: unknown): Record<string, unknown> | null {
  try {
    const value = typeof raw === "string" ? JSON.parse(raw) : raw;
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
/** Two exclusive encodings of the same fixed built-in. Never infer a price from
 * a display ID, a composite with a similar name, a missing version, or dual fields. */
function localProcessorKey(node: LocalRefreshQuoteFacts["nodes"][number]):
  "text-pass@1" | "text-template@1" | undefined {
  const ref = node.capabilityRef;
  if (ref === undefined)
    return node.capability === "text-pass@1" || node.capability === "text-template@1"
      ? node.capability : undefined;
  if (node.capability !== undefined || !ref || typeof ref !== "object" ||
      Object.keys(ref).length !== 3 || ref.kind !== "node" || ref.version !== "1") return undefined;
  if (ref.id === "text-pass") return "text-pass@1";
  if (ref.id === "text-template") return "text-template@1";
  return undefined;
}
/**
 * Only the actual built-in deterministic processor adapters can be independently
 * proven network:none/cost:none: catalog text-pass@1 and text-template@1 map to
 * processor@1 (the shared executor does local field/template operations only).
 * A single proven C4 text human task likewise has no model/network work; the
 * existing human-task host must still require a real saved submission.
 * AI Processing, remote providers and any mixed closure have no verified monetary
 * upper bound in today's catalog and must stop as unknown, without asking a model.
 */
export function quoteDeterministicRefresh(
  op: RefreshReference,
  plan: RefreshPlan,
  facts: LocalRefreshQuoteFacts | null,
  expiresAt: number,
): RefreshPublicQuote {
  if (
    !facts ||
    op.projectId !== facts.projectId ||
    op.coordinatorId !== facts.coordinatorId ||
    op.runId !== facts.runId ||
    !facts.scopeRevision ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt < 0 ||
    !plan.approvedCandidate.length ||
    new Set(plan.approvedCandidate).size !== plan.approvedCandidate.length ||
    plan.blockers.length ||
    plan.skipped.length
  )
    return unknown();
  const ordered: unknown[] = [];
  for (const id of plan.approvedCandidate) {
    const matches = facts.nodes.filter((n) => n.nodeId === id);
    if (matches.length !== 1) return unknown();
    const n = matches[0],
      a = config(n.physicalConfig),
      b = config(n.snapshotConfig);
    if (
      n.contractVersion !== 1 ||
      !a ||
      !b ||
      canonicalFlowJson(a) !== canonicalFlowJson(b)
    )
      return unknown();
    if (n.kind === "human-task") {
      const valid = HumanTaskNodeConfigSchema.safeParse(a);
      if (
        plan.approvedCandidate.length !== 1 ||
        !n.supportedLocalHumanText ||
        n.physicalType !== "human-task" ||
        n.snapshotType !== "human-task" ||
        !valid.success ||
        valid.data.outputType !== "text" ||
        n.capability !== undefined || n.capabilityRef !== undefined
      )
        return unknown();
      ordered.push([
        id,
        "human-text-c4-local-v1",
        n.contractVersion,
        canonicalFlowJson(a),
      ]);
      continue;
    }
    if (
      n.kind !== "capability" ||
      n.physicalType !== "processor" ||
      n.snapshotType !== "processor"
    )
      return unknown();
    const capability = localProcessorKey(n);
    if (capability === "text-pass@1") {
      if (a.operation !== "pass") return unknown();
    } else if (capability === "text-template@1") {
      if (
        a.operation !== "template" ||
        typeof a.template !== "string" ||
        !a.template.trim()
      )
        return unknown();
    } else return unknown();
    ordered.push([id, capability, n.contractVersion, canonicalFlowJson(a)]);
  }
  const quoteId =
    "sha256:" +
    createHash("sha256")
      .update(
        canonicalFlowJson([
          op,
          facts.scopeRevision,
          ordered,
          expiresAt,
          "local-processor-only-v1",
        ]),
      )
      .digest("hex");
  return {
    kind: "bounded",
    quoteId,
    currency: "CNY",
    maxMinorUnits: 0,
    expiresAt,
  };
}
