import type Database from "better-sqlite3";
import type { BrowserWindow, MessageBoxOptions } from "electron";
import type { ProjectFile } from "../../shared/types";
import type { StageWorkspacePrincipal } from "./stage-workspace-host";
import type { FlowCoordinatorHost } from "./coordinator-host";
import type { CoordinationRun } from "./coordination-store";
import type { RefreshAuthority } from "./selective-refresh-host-contract";
import { flowBusinessGraph } from "../../shared/agent-flow/scoped-graph-contract";
import { supportedRefreshHuman } from "./selective-refresh-human";
import {
  assertRefreshDiscoverySource,
  projectRefreshDiscovery,
} from "./selective-refresh-discovery";
import { SelectiveRefreshAccess } from "./selective-refresh-access";
import {
  quoteDeterministicRefresh,
  type LocalRefreshQuoteFacts,
} from "./selective-refresh-local-quote";
import { confirmNativeRefresh } from "./selective-refresh-native-confirm";
import {
  RefreshPreviewInputSchema,
  RefreshDiscoverInputSchema,
  RefreshDiscoverResultSchema,
  RefreshResumeInputSchema,
  RefreshReferenceSchema,
  RefreshResultSchema,
  RefreshInspectResultSchema,
  type RefreshAction,
  type RefreshReference,
} from "../../shared/agent-flow/selective-refresh-transport";
type Principal = StageWorkspacePrincipal;
type RefreshCoordinator = Pick<
  FlowCoordinatorHost,
  | "store"
  | "previewSelectiveRefresh"
  | "applySelectiveRefresh"
  | "inspectSelectiveRefresh"
  | "recoverSelectiveRefresh"
  | "resumeSelectiveRefresh"
>;
export interface RefreshServiceDeps {
  coordinator: RefreshCoordinator;
  readProject: (id: string) => ProjectFile | null;
  /** Main-only callback: current attached project generation, not a renderer request value. */
  attachmentEpoch: (id: string) => number | null;
  active: (id: string) => boolean;
  getWindow: () => BrowserWindow | null;
  trustedPages: () => readonly string[];
  trustedEntry: (url: string) => boolean;
  show: (
    owner: BrowserWindow,
    options: MessageBoxOptions,
  ) => Promise<{ response: number }>;
}
const deny = (code: string): never => {
  throw Error(code);
};
/** Same exact document+project attachment token. Navigation away and back, canvas reopen,
 * renderer crash, hidden/retired window, licensing/feature loss cannot revive a send grant. */
export function refreshDocumentIdentity(
  d: Pick<
    RefreshServiceDeps,
    "attachmentEpoch" | "active" | "getWindow" | "trustedEntry"
  >,
): (projectId: string) => object | null {
  let current: {
    w: BrowserWindow;
    frame: object;
    url: string;
    projectId: string;
    epoch: number;
    token: object;
  } | null = null;
  const bound = new WeakSet<BrowserWindow>();
  return (projectId) => {
    if (!d.active(projectId)) {
      current = null;
      return null;
    }
    const w = d.getWindow(),
      epoch = d.attachmentEpoch(projectId);
    if (
      !w ||
      w.isDestroyed() ||
      !w.isVisible() ||
      w.webContents.isDestroyed() ||
      epoch === null
    ) {
      current = null;
      return null;
    }
    const f = w.webContents.mainFrame;
    if (!f || f.detached || f.isDestroyed() || !d.trustedEntry(f.url)) {
      current = null;
      return null;
    }
    if (!bound.has(w)) {
      const invalidate = (): void => {
        if (current?.w === w) current = null;
      };
      w.on("close", invalidate);
      w.on("closed", invalidate);
      w.on("hide", invalidate);
      w.webContents.on("did-start-navigation", invalidate);
      w.webContents.on("render-process-gone", invalidate);
      w.webContents.on("destroyed", invalidate);
      bound.add(w);
    }
    if (
      !current ||
      current.w !== w ||
      current.frame !== f ||
      current.url !== f.url ||
      current.projectId !== projectId ||
      current.epoch !== epoch
    )
      current = { w, frame: f, url: f.url, projectId, epoch, token: {} };
    return current.token;
  };
}
export interface SelectiveRefreshServices {
  dispatch(
    action: RefreshAction,
    raw: unknown,
    p: Principal,
    replay: boolean,
  ): Promise<unknown>;
}
export function createSelectiveRefreshServices(
  db: Database.Database,
  deps: RefreshServiceDeps,
): SelectiveRefreshServices {
  const { coordinator } = deps;
  const frame = refreshDocumentIdentity(deps);
  const runFor = (op: RefreshReference): CoordinationRun | null => {
    const r = coordinator.store.byTask(op.projectId, op.runId);
    return r &&
      r.nodeId === op.coordinatorId &&
      coordinator.store.latest(op.projectId, op.coordinatorId)?.taskId ===
        op.runId
      ? r
      : null;
  };
  const readQuoteFacts = (
    op: RefreshReference,
  ): LocalRefreshQuoteFacts | null => {
    const run = runFor(op),
      file = deps.readProject(op.projectId),
      graph = run?.config.graph;
    if (
      !run ||
      !file ||
      file.meta.id !== op.projectId ||
      !graph ||
      graph.inputProtocol !== "scoped-v2"
    )
      return null;
    const board = (
      file.tldrawSnapshot as {
        store?: Record<
          string,
          {
            id: string;
            type: string;
            props?: { nodeType?: string; config?: unknown };
          }
        >;
      }
    )?.store;
    return {
      projectId: op.projectId,
      coordinatorId: op.coordinatorId,
      runId: op.runId,
      scopeRevision: run.scopeRevision,
      nodes: flowBusinessGraph(graph).nodes.map((n) => {
        const found = file.nodes.filter((x) => x.id === n.nodeId),
          x = found.length === 1 ? found[0] : undefined;
        const card = board?.[n.nodeId],
          snapshot =
            card?.type === "node-card" && card.id === n.nodeId
              ? card.props
              : undefined;
        return {
          nodeId: n.nodeId,
          kind: n.kind,
          capability: n.capability,
          capabilityRef: n.capabilityRef,
          physicalType: x?.type,
          contractVersion: x?.contractVersion,
          physicalConfig: x?.params.config,
          snapshotType: snapshot?.nodeType,
          snapshotConfig: snapshot?.config,
          supportedLocalHumanText: supportedRefreshHuman(file, n),
        };
      }),
    };
  };
  const access = new SelectiveRefreshAccess(db, {
    frame,
    scope: (op) => {
      const run = runFor(op),
        graph = run?.config.graph;
      return run && graph
        ? [run.nodeId, ...flowBusinessGraph(graph).nodes.map((n) => n.nodeId)]
        : null;
    },
    quote: (op, plan, expiry) =>
      quoteDeterministicRefresh(op, plan, readQuoteFacts(op), expiry),
    confirm: (input, source, actor) =>
      confirmNativeRefresh(
        deps.getWindow,
        deps.trustedPages(),
        input,
        source,
        actor,
        deps.show,
      ),
  });
  const authority = (
    p: Principal,
  ): RefreshAuthority & {
    readSavedProject: (id: string) => ProjectFile | null;
  } => ({
    readSavedProject: (id) => (frame(id) ? deps.readProject(id) : null),
    authorize: (sender, op, ids, action) =>
      sender.source === p.source && sender.id === p.id
        ? access.authorize(sender, op, ids, action)
        : null,
    quote: (op, plan) => access.quote(p, op, plan),
    confirm: (input) => access.confirm(p, input),
  });
  return {
    async dispatch(
      action: RefreshAction,
      raw: unknown,
      p: Principal,
      replay: boolean,
    ): Promise<unknown> {
      const auth = authority(p);
      if (action === "refreshDiscover") {
        const scope = RefreshDiscoverInputSchema.parse(raw);
        if (!access.canDiscover(scope, p)) return deny("WORKSPACE_FORBIDDEN");
        const run = runFor({ ...scope, operationId: "discovery" }),
          file = auth.readSavedProject(scope.projectId);
        if (!run) return deny("FLOW_REFRESH_SCOPE_INVALID");
        assertRefreshDiscoverySource(run, file);
        const projection = projectRefreshDiscovery(db, run, file);
        // Do not let another caller's receipt displace a current operation or expose its ID.
        const ids = run.stageRefresh
          ? [run.stageRefresh.operationId]
          : (run.stageRefreshHistory ?? []).map((r) => r.operationId).reverse();
        let receipt: ReturnType<typeof RefreshInspectResultSchema.parse> = null;
        for (const operationId of ids) {
          const op = { ...scope, operationId };
          if (!access.canReadReceipt(op, p)) continue;
          receipt = RefreshInspectResultSchema.parse(
            coordinator.inspectSelectiveRefresh(op, p, auth),
          );
          if (receipt) break;
        }
        return RefreshDiscoverResultSchema.parse({
          ...projection,
          receipt,
          resumeAvailable:
            !!receipt &&
            receipt.state === "waiting" &&
            !!access.authorize(
              p,
              { ...scope, operationId: receipt.operationId },
              receipt.approvedNodeIds,
              "wave",
            ),
        });
      }
      if (action === "refreshPreview") {
        const q = access.begin(RefreshPreviewInputSchema.parse(raw), p);
        try {
          return access.markReviewed(
            q,
            p,
            coordinator.previewSelectiveRefresh(q, p, auth),
          );
        } catch (e) {
          access.abandon(q, p);
          throw e;
        }
      }
      const resume =
        action === "refreshResume" ? RefreshResumeInputSchema.parse(raw) : null;
      const q = resume
        ? RefreshReferenceSchema.parse({
            projectId: resume.projectId,
            coordinatorId: resume.coordinatorId,
            runId: resume.runId,
            operationId: resume.operationId,
          })
        : RefreshReferenceSchema.parse(raw);
      if (action === "refreshInspect")
        return RefreshInspectResultSchema.parse(
          coordinator.inspectSelectiveRefresh(q, p, auth),
        );
      // Generic envelope replay never calls a mutator. A prior native choice with
      // a crash before admission may have no core receipt; do not repeat by guessing.
      if (
        replay ||
        (action === "refreshApply" && access.hasDurableIntent(q, p))
      ) {
        const r = RefreshInspectResultSchema.parse(
          coordinator.inspectSelectiveRefresh(q, p, auth),
        );
        if (!r) return deny("FLOW_REFRESH_RECOVERY_REQUIRED");
        return r;
      }
      if (resume)
        return RefreshResultSchema.parse(
          await coordinator.resumeSelectiveRefresh(resume, p, auth),
        );
      if (action === "refreshRecover")
        return RefreshResultSchema.parse(
          coordinator.recoverSelectiveRefresh(q, p, auth),
        );
      return RefreshResultSchema.parse(
        await coordinator.applySelectiveRefresh(q, p, auth),
      );
    },
  };
}
