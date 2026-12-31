import Database from "better-sqlite3";
import { describe, it, expect, afterEach, vi } from "vitest";
import { SELECTIVE_REFRESH_AUTHORITY_DDL } from "../src/main/agent-flow/selective-refresh-authority-schema";
import { SelectiveRefreshAccess } from "../src/main/agent-flow/selective-refresh-access";
import {
  RefreshPreviewInputSchema,
  RefreshReferenceSchema,
  type RefreshPlan,
} from "../src/shared/agent-flow/selective-refresh-transport";
const dbs: Database.Database[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});
const p = { source: "mcp" as const, id: "a".repeat(64) },
  other = { source: "mcp" as const, id: "b".repeat(64) };
const op = {
  projectId: "project",
  coordinatorId: "root",
  runId: "run",
  operationId: "op",
  selectedNodeIds: ["target"],
};
const ref = {
  projectId: "project",
  coordinatorId: "root",
  runId: "run",
  operationId: "op",
};
const plan: RefreshPlan = {
  selected: ["target"],
  required: ["pre"],
  approvedCandidate: ["pre", "target"],
  retainedStale: ["untouched"],
  ready: ["pre"],
  skipped: [],
  reasons: [{ nodeId: "pre", neededBy: "target", reason: "data" }],
  blockers: [],
};
function setup() {
  const db = new Database(":memory:");
  dbs.push(db);
  db.exec(
    "PRAGMA foreign_keys=ON; CREATE TABLE projects(id TEXT PRIMARY KEY); INSERT INTO projects VALUES ('project')",
  );
  db.exec(SELECTIVE_REFRESH_AUTHORITY_DDL);
  let frame: object | null = {},
    now = 1000,
    allow = true,
    changed = false;
  const confirm = vi.fn(async () => allow);
  const deps = {
    now: () => now,
    frame: (projectId: string) => (projectId === "project" ? frame : null),
    scope: (q: typeof ref) =>
      q.runId === "run" &&
      q.coordinatorId === "root" &&
      q.projectId === "project"
        ? ["root", "pre", "target", "untouched"]
        : null,
    quote: (_q: typeof ref, _plan: RefreshPlan, expiresAt: number) =>
      changed
        ? { kind: "unknown" as const }
        : {
            kind: "bounded" as const,
            quoteId: "fixed-price",
            currency: "CNY",
            maxMinorUnits: 0,
            expiresAt,
          },
    confirm,
  };
  const access = new SelectiveRefreshAccess(db, deps);
  function preview() {
    access.begin(op, p);
    expect(access.authorize(p, ref, ["target"], "preview")).not.toBeNull();
    expect(
      access.authorize(p, ref, ["pre", "target"], "preview"),
    ).not.toBeNull();
    const quote = access.quote(p, ref, plan);
    const result = access.markReviewed(op, p, {
      operationId: "op",
      plan,
      quote,
      expiresAt: 121000,
    });
    return { request: op, scope: result.plan, quote: result.quote };
  }
  return {
    db,
    access,
    deps,
    preview,
    confirm,
    changeFrame: () => {
      frame = {};
    },
    closeFrame: () => {
      frame = null;
    },
    expire: () => {
      now = 200000;
    },
    deny: () => {
      allow = false;
    },
    changeQuote: () => {
      changed = true;
    },
  };
}
describe("D5 independent exact-scope transport authority (synthetic adapter, no real human approval)", () => {
  it("rejects extra approval, identity, expiry, quoted cost and malformed duplicate input at the shared wire", () => {
    expect(RefreshPreviewInputSchema.safeParse(op).success).toBe(true);
    for (const extra of [
      { actor: "owner" },
      { humanConfirmed: true },
      { approve: true },
      { maxMinorUnits: 0 },
      { authorizationRevision: "fake" },
      { selectedNodeIds: ["target", "target"] },
    ])
      expect(
        RefreshPreviewInputSchema.safeParse({ ...op, ...extra }).success,
      ).toBe(false);
    expect(
      RefreshReferenceSchema.safeParse({ ...ref, selectedNodeIds: ["target"] })
        .success,
    ).toBe(false);
  });
  it("allows only exact native-approved wave scope; never reuses D4 permission or previews alone", async () => {
    const f = setup();
    expect(f.access.authorize(p, ref, ["pre", "target"], "wave")).toBeNull();
    expect(
      f.access.authorize(
        { id: "local-owner", source: "mcp" },
        ref,
        ["pre", "target"],
        "apply",
      ),
    ).toBeNull();
    const q = f.preview(),
      pre = f.access.authorize(p, ref, ["pre", "target"], "apply");
    expect(pre).not.toBeNull();
    expect(f.access.authorize(p, ref, ["pre", "target"], "wave")).toBeNull();
    expect(
      f.access.authorize(other, ref, ["pre", "target"], "apply"),
    ).toBeNull();
    expect(
      f.access.authorize(p, ref, ["pre", "target", "untouched"], "apply"),
    ).toBeNull();
    expect(
      await f.access.confirm(p, {
        ...q,
        scope: { ...q.scope, approvedCandidate: ["target"] },
      }),
    ).toBe(false);
    expect(f.confirm).not.toHaveBeenCalled();
    expect(await f.access.confirm(p, q)).toBe(true);
    expect(f.access.authorize(p, ref, ["target"], "wave")).toBeNull();
    expect(f.access.authorize(p, ref, ["pre", "target"], "wave")).toEqual(pre);
    f.changeFrame();
    expect(f.access.authorize(p, ref, ["pre", "target"], "wave")).toBeNull();
    expect(f.confirm).toHaveBeenCalledTimes(1);
  });
  it("reopen with exact credential reads/reconciles same original epoch, never gets new send grant", async () => {
    const f = setup(),
      q = f.preview(),
      before = f.access.authorize(p, ref, ["pre", "target"], "apply");
    expect(await f.access.confirm(p, q)).toBe(true);
    f.changeFrame();
    const reopened = new SelectiveRefreshAccess(f.db, f.deps);
    expect(reopened.authorize(p, ref, ["pre", "target"], "recover")).toEqual(
      before,
    );
    expect(reopened.authorize(p, ref, ["pre", "target"], "inspect")).toEqual(
      before,
    );
    for (const a of ["apply", "wave"] as const)
      expect(reopened.authorize(p, ref, ["pre", "target"], a)).toBeNull();
    expect(
      reopened.authorize(other, ref, ["pre", "target"], "recover"),
    ).toBeNull();
    expect(reopened.authorize(p, ref, ["target"], "recover")).toBeNull();
    expect(() => reopened.begin(op, p)).toThrow("FLOW_REFRESH_PREVIEW_CHANGED");
    f.closeFrame();
    expect(reopened.authorize(p, ref, ["pre", "target"], "recover")).toBeNull();
    const raw = JSON.stringify(
      f.db.prepare("SELECT * FROM flow_selective_refresh_authorities").all(),
    );
    expect(raw).not.toContain(p.id);
  });
  it("native rejection stores only bounded metadata; replay never reopens dialog or executes", async () => {
    const f = setup(),
      q = f.preview();
    f.deny();
    expect(await f.access.confirm(p, q)).toBe(false);
    // The core now owns the sole durable business cancellation receipt. This table
    // attests its original actor and full scope only (never a copied business result).
    expect(
      f.db
        .prepare("SELECT state FROM flow_selective_refresh_authorities")
        .pluck()
        .get(),
    ).toBe("declined");
    const restored = new SelectiveRefreshAccess(f.db, f.deps);
    expect(restored.hasDurableIntent(ref, p)).toBe(true);
    expect(
      restored.authorize(p, ref, ["pre", "target"], "inspect"),
    ).not.toBeNull();
    expect(() => restored.hasDurableIntent(ref, other)).toThrow(
      "WORKSPACE_FORBIDDEN",
    );
    expect(restored.authorize(p, ref, ["pre", "target"], "wave")).toBeNull();
    expect(f.confirm).toHaveBeenCalledTimes(1);
    f.db.prepare("DELETE FROM projects WHERE id=?").run("project");
    expect(
      f.db
        .prepare("SELECT count(*) FROM flow_selective_refresh_authorities")
        .pluck()
        .get(),
    ).toBe(0);
  });
  it("late choice, changed exact cost or unknown bound leave no approved authority", async () => {
    for (const mode of ["frame", "cost", "time"] as const) {
      const f = setup(),
        q = f.preview();
      f.confirm.mockImplementationOnce(async () => {
        if (mode === "frame") f.changeFrame();
        if (mode === "cost") f.changeQuote();
        if (mode === "time") f.expire();
        return true;
      });
      expect(await f.access.confirm(p, q)).toBe(false);
      expect(
        f.db
          .prepare(
            "SELECT count(*) FROM flow_selective_refresh_authorities WHERE state='confirmed'",
          )
          .pluck()
          .get(),
      ).toBe(0);
      expect(
        f.db
          .prepare("SELECT state FROM flow_selective_refresh_authorities")
          .pluck()
          .get(),
      ).toBe("declined");
      expect(f.access.authorize(p, ref, ["pre", "target"], "wave")).toBeNull();
    }
  });
});
