import { randomUUID, createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { canonicalFlowJson } from "../../shared/agent-flow/semantic-revision";
import {
  RefreshReferenceSchema,
  RefreshPreviewInputSchema,
  RefreshPreviewResultSchema,
  RefreshBoundedQuoteSchema,
  type RefreshReference,
  type RefreshPreviewInput,
  type RefreshPlan,
  type RefreshPublicQuote,
  type RefreshPreviewResult,
} from "../../shared/agent-flow/selective-refresh-transport";
import type { StageWorkspacePrincipal } from "./stage-workspace-host";
type Principal = StageWorkspacePrincipal;
type Action = "preview" | "apply" | "inspect" | "recover" | "wave";
type Entry = {
  op: RefreshPreviewInput;
  owner: string;
  source: Principal["source"];
  actor: string;
  epoch: string;
  frame: object;
  expiresAt: number;
  state: "previewing" | "ready" | "confirming" | "approved" | "denied";
  candidate?: string[];
  reviewed?: RefreshPreviewResult;
};
type Stored = {
  owner_digest: string;
  epoch: string;
  selected_json: string;
  approved_json: string;
  state: "confirmed" | "declined";
};
export type RefreshConfirmation = {
  request: RefreshPreviewInput;
  scope: RefreshPlan;
  quote: RefreshPublicQuote;
};
export interface RefreshAccessDeps {
  /** Trusted main-only document, active saved project, license and feature gate. */
  frame: (projectId: string) => object | null;
  /** Exact current run and all owned business node IDs, without any client claims. */
  scope: (op: RefreshReference) => readonly string[] | null;
  /** Must have an independently verified upper bound. No caller-provided price. */
  quote: (
    op: RefreshReference,
    plan: RefreshPlan,
    expiresAt: number,
  ) => RefreshPublicQuote;
  confirm: (
    p: RefreshConfirmation,
    source: Principal["source"],
    actorFingerprint: string,
  ) => Promise<boolean>;
  now?: () => number;
}
const digest = (v: unknown): string =>
  createHash("sha256").update(canonicalFlowJson(v)).digest("hex");
const same = (a: unknown, b: unknown): boolean =>
  canonicalFlowJson(a) === canonicalFlowJson(b);
const equalSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x) => b.includes(x));
const deny = (code = "WORKSPACE_FORBIDDEN"): never => {
  throw Error(code);
};
/** Persistent rows attest original consent only, NEVER a renewable send grant.
 * An in-memory approval belongs to this actual document and expires. A fresh process
 * may inspect/reconcile original receipts by exact authenticated owner only. */
export class SelectiveRefreshAccess {
  private readonly entries = new Map<string, Entry>();
  private readonly now: () => number;
  constructor(
    private readonly db: Database.Database,
    private readonly deps: RefreshAccessDeps,
  ) {
    this.now = deps.now ?? Date.now;
  }
  private reference(op: RefreshReference): RefreshReference {
    return RefreshReferenceSchema.parse({
      projectId: op.projectId,
      coordinatorId: op.coordinatorId,
      runId: op.runId,
      operationId: op.operationId,
    });
  }
  private key(op: RefreshReference): string {
    return canonicalFlowJson(this.reference(op));
  }
  private owner(p: Principal): string {
    if (p.source === "desktop" && p.id === "local-owner") return p.id;
    if (
      (p.source === "cli" || p.source === "mcp") &&
      /^[a-f0-9]{64}$/.test(p.id)
    )
      return p.id;
    return deny();
  }
  private actor(p: Principal): string {
    return digest([p.source, this.owner(p)]);
  }
  private stored(op: RefreshReference): Stored | undefined {
    return this.db
      .prepare(
        "SELECT owner_digest,epoch,selected_json,approved_json,state FROM flow_selective_refresh_authorities WHERE project_id=? AND coordinator_id=? AND run_id=? AND operation_id=?",
      )
      .get(op.projectId, op.coordinatorId, op.runId, op.operationId) as
      Stored | undefined;
  }
  private validScope(op: RefreshReference, ids: readonly string[]): boolean {
    const allowed = this.deps.scope(this.reference(op));
    return (
      !!allowed &&
      !!this.deps.frame(op.projectId) &&
      ids.length > 0 &&
      new Set(ids).size === ids.length &&
      ids.every((id) => allowed.includes(id))
    );
  }
  private live(e: Entry): boolean {
    return (
      this.now() < e.expiresAt &&
      this.deps.frame(e.op.projectId) === e.frame &&
      this.entries.get(this.key(e.op)) === e
    );
  }
  private entry(op: RefreshReference, p: Principal): Entry {
    const e = this.entries.get(this.key(op));
    if (!e || e.actor !== this.actor(p) || !this.live(e))
      return deny("WORKSPACE_FORBIDDEN");
    return e;
  }
  begin(raw: unknown, p: Principal): RefreshPreviewInput {
    const op = RefreshPreviewInputSchema.parse(raw),
      k = this.key(op),
      actor = this.actor(p);
    if (!this.validScope(op, op.selectedNodeIds) || this.stored(op))
      return deny("FLOW_REFRESH_PREVIEW_CHANGED");
    for (const [id, e] of this.entries)
      if (!this.live(e)) this.entries.delete(id);
    const old = this.entries.get(k);
    if (old) {
      if (
        old.actor !== actor ||
        !same(old.op, op) ||
        old.state === "confirming" ||
        old.state === "approved" ||
        old.state === "denied"
      )
        return deny("FLOW_REFRESH_PREVIEW_CHANGED");
      old.state = "previewing";
      return op;
    }
    if (this.entries.size >= 64) return deny("AGENT_TASK_BUSY");
    const frame = this.deps.frame(op.projectId);
    if (!frame) return deny();
    this.entries.set(k, {
      op,
      actor,
      owner: this.owner(p),
      source: p.source,
      epoch: randomUUID(),
      frame,
      expiresAt: this.now() + 120000,
      state: "previewing",
    });
    return op;
  }
  abandon(raw: RefreshReference, p: Principal): void {
    const e = this.entries.get(this.key(raw));
    if (e && e.actor === this.actor(p) && e.state === "previewing")
      this.entries.delete(this.key(raw));
  }
  markReviewed(
    raw: RefreshPreviewInput,
    p: Principal,
    value: unknown,
  ): RefreshPreviewResult {
    const e = this.entry(raw, p),
      v = RefreshPreviewResultSchema.parse(value);
    if (
      e.state !== "previewing" ||
      v.operationId !== raw.operationId ||
      !same(e.op, raw) ||
      !equalSet(v.plan.selected, raw.selectedNodeIds) ||
      !v.plan.selected.every((id) => v.plan.approvedCandidate.includes(id)) ||
      !v.plan.required.every((id) => v.plan.approvedCandidate.includes(id)) ||
      !e.candidate ||
      !same(e.candidate, v.plan.approvedCandidate) ||
      v.plan.blockers.length ||
      v.plan.skipped.length ||
      v.quote.expiresAt > e.expiresAt ||
      v.expiresAt > v.quote.expiresAt ||
      v.expiresAt <= this.now()
    )
      return deny("FLOW_REFRESH_PREVIEW_CHANGED");
    e.reviewed = structuredClone(v);
    e.state = "ready";
    return v;
  }
  authorize(
    p: Principal,
    op: RefreshReference,
    exact: readonly string[],
    action: Action,
  ): { stablePrincipalScope: string; authorizationRevision: string } | null {
    let owner: string;
    try {
      owner = this.owner(p);
    } catch {
      return null;
    }
    const actor = this.actor(p);
    if (!this.validScope(op, exact)) return null;
    if (action === "inspect" || action === "recover") {
      const r = this.stored(op);
      if (r) {
        if (
          r.owner_digest !== actor ||
          !same(JSON.parse(r.approved_json), exact)
        )
          return null;
        return { stablePrincipalScope: owner, authorizationRevision: r.epoch };
      }
      // Unknown lookup is inert. Only the coordinator's metadata sentinel may return null.
      if (
        action === "inspect" &&
        exact.length === 1 &&
        exact[0] === op.coordinatorId
      )
        return {
          stablePrincipalScope: owner,
          authorizationRevision: "no-receipt",
        };
      return null;
    }
    let e: Entry;
    try {
      e = this.entry(op, p);
    } catch {
      return null;
    }
    if (action === "preview") {
      if (e.state !== "previewing") return null;
      if (
        exact.length < e.op.selectedNodeIds.length ||
        !e.op.selectedNodeIds.every((id) => exact.includes(id))
      )
        return null;
      if (oldCandidateMismatch(e, exact)) return null;
      // On the first call the host validates the selected IDs. It then determines the
      // full approved scope from trusted graph dependencies, never from the caller.
      if (
        !e.candidate ||
        equalSet(e.candidate, e.op.selectedNodeIds) ||
        !equalSet(exact, e.op.selectedNodeIds)
      )
        e.candidate = [...exact];
    } else {
      if (!e.reviewed || !e.candidate) return null;
      if (action === "wave") {
        if (e.state !== "approved" || !same(e.candidate, exact)) return null;
      } else {
        if (
          !["ready", "confirming", "approved"].includes(e.state) ||
          !(same(e.candidate, exact) || equalSet(e.op.selectedNodeIds, exact))
        )
          return null;
      }
    }
    return { stablePrincipalScope: owner, authorizationRevision: e.epoch };
  }
  quote(
    p: Principal,
    op: RefreshReference,
    plan: RefreshPlan,
  ): RefreshPublicQuote {
    const e = this.entry(op, p);
    if (
      !e.candidate ||
      !same(e.candidate, plan.approvedCandidate) ||
      !equalSet(e.op.selectedNodeIds, plan.selected)
    )
      return { kind: "unknown" };
    const raw = this.deps.quote(this.reference(op), plan, e.expiresAt);
    const quote = RefreshBoundedQuoteSchema.safeParse(raw);
    if (
      !quote.success ||
      quote.data.expiresAt <= this.now() ||
      quote.data.expiresAt > e.expiresAt
    )
      return { kind: "unknown" };
    return quote.data;
  }
  async confirm(p: Principal, input: RefreshConfirmation): Promise<boolean> {
    const e = this.entry(input.request, p);
    if (
      e.state !== "ready" ||
      !e.reviewed ||
      !same(e.op, input.request) ||
      !same(e.reviewed.plan, input.scope) ||
      !same(e.reviewed.quote, input.quote) ||
      !this.validScope(input.request, input.scope.approvedCandidate) ||
      !same(this.quote(p, input.request, input.scope), input.quote)
    )
      return false;
    e.state = "confirming";
    let ok = false;
    try {
      ok = await this.deps.confirm(
        structuredClone(input),
        p.source,
        e.actor.slice(0, 16),
      );
    } catch {
      /* default deny */
    }
    let stillValid = false;
    try {
      stillValid =
        this.live(e) &&
        e.state === "confirming" &&
        this.validScope(input.request, input.scope.approvedCandidate) &&
        same(this.quote(p, input.request, input.scope), input.quote);
    } catch {
      /* invalidated */
    }
    ok = ok && stillValid;
    // A dismissed/expired/changed approval is a DENIAL, not a send grant. Its
    // original authenticated scope may attest the core's durable cancelled receipt.

    // Immutable consent provenance. On restart it can settle only an already admitted
    // outcome; it cannot revive this ephemeral window-scoped approval.
    try {
      this.db
        .prepare(
          "INSERT INTO flow_selective_refresh_authorities(project_id,coordinator_id,run_id,operation_id,owner_digest,epoch,selected_json,approved_json,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          e.op.projectId,
          e.op.coordinatorId,
          e.op.runId,
          e.op.operationId,
          e.actor,
          e.epoch,
          JSON.stringify(e.op.selectedNodeIds),
          JSON.stringify(e.candidate),
          ok ? "confirmed" : "declined",
          this.now(),
        );
    } catch {
      return false;
    }
    e.state = ok ? "approved" : "denied";
    return ok;
  }
  /** Discovery does not use an operation key supplied by the caller, a guessed receipt,
   * or any in-memory approval belonging to another principal. */
  canDiscover(
    scope: Omit<RefreshReference, "operationId">,
    p: Principal,
  ): boolean {
    try {
      this.owner(p);
      return this.validScope({ ...scope, operationId: "discovery" }, [
        scope.coordinatorId,
      ]);
    } catch {
      return false;
    }
  }
  canReadReceipt(op: RefreshReference, p: Principal): boolean {
    try {
      const row = this.stored(op);
      return (
        !!row &&
        row.owner_digest === this.actor(p) &&
        this.validScope(op, JSON.parse(row.approved_json))
      );
    } catch {
      return false;
    }
  }
  /** Never execute from an old durable grant even if a native user chose it before a crash. */
  hasDurableIntent(op: RefreshReference, p: Principal): boolean {
    const row = this.stored(op);
    if (!row) return false;
    if (
      row.owner_digest !== this.actor(p) ||
      !this.validScope(op, JSON.parse(row.approved_json))
    )
      return deny();
    return true;
  }
}
function oldCandidateMismatch(e: Entry, exact: readonly string[]): boolean {
  return (
    !!e.candidate &&
    !equalSet(exact, e.op.selectedNodeIds) &&
    !equalSet(e.candidate, e.op.selectedNodeIds) &&
    !same(e.candidate, exact)
  );
}
