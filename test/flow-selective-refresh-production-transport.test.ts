// @vitest-environment jsdom
// Production selective-refresh transport using the actual processor fixture. Synthetic native response is not human acceptance. The original expanded fixture remains unchanged.
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import type Database from "better-sqlite3";
import type { BrowserWindow } from "electron";
import { createSelectiveRefreshServices } from "../src/main/agent-flow/selective-refresh-services";
import { LocalAccessService } from "../src/main/agent-access/service";
import { publishStageTransportPort } from "../src/main/agent-access/stage-workspace-bridge";
import {
  isRefreshAction,
  RefreshPreviewResultSchema,
  RefreshResultSchema,
} from "../src/shared/agent-flow/selective-refresh-transport";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  FlowGraphSchema,
  FlowNodeSchema,
  validateFlowGraph,
} from "../src/shared/agent-flow/flow-graph";
import { AgentSdkModel } from "../src/main/agent-flow/runtime-model";
import { createScopedAgentFetchTransport } from "../src/main/agent-flow/scoped-model-input";
import {
  StageWorkspaceHost,
  stageWorkspaceFlagKey,
} from "../src/main/agent-flow/stage-workspace-host";
import { StageRevisionHost } from "../src/main/agent-flow/stage-revision-host";

import { admitHumanTaskSubmission } from "../src/shared/agent-flow/human-task-submission";
import { HumanTaskInstanceSchema } from "../src/shared/agent-flow/node-contracts";
import {
  pelicanGraph,
  QA_CARD,
  QA_BINDINGS,
} from "./harness/agent-flow/stage-workspace/pelican-graph";
import {
  mount,
  projectId,
  shapeId,
  sendTool,
  useNodeFetchAbortSignals,
} from "./helpers/agent-flow-minimum-input-fixture";

const scopedDb = vi.hoisted(() => ({
  db: null as Database.Database | null,
  dir: "",
}));
vi.mock("../src/main/store/db", async (orig) => {
  const source = await orig<typeof import("../src/main/store/db")>();
  const need = (): Database.Database => {
    if (!scopedDb.db) throw Error("isolated database not mounted");
    return scopedDb.db;
  };
  return {
    ...source,
    getDb: need,
    getDataDir: () => scopedDb.dir,
    getSetting: (k: string) =>
      (need()
        .prepare("SELECT value FROM settings WHERE key=?")
        .pluck()
        .get(k) as string | undefined) ?? null,
    setSetting: (k: string, v: string) => {
      need()
        .prepare("INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)")
        .run(k, v);
    },
  };
});
afterEach(() => {
  publishStageTransportPort(undefined);
  scopedDb.db = null;
  scopedDb.dir = "";
});
beforeEach(useNodeFetchAbortSignals);
export function expandedRefreshGraph(kind: "processor" | "agent") {
  const graph = pelicanGraph();
  graph.graphId = "pelican-refresh-" + kind;
  graph.exits = ["board", "scene", "prop"];
  graph.nodes = graph.nodes.filter((n) => n.nodeId !== "board");
  graph.edges = graph.edges.filter((e) => e.to.nodeId !== "board");
  const roleSelector = {
    sourceStageKey: "role",
    sourcePortId: "out-text",
    path: "text",
    as: "text" as const,
    required: true,
  };
  const edge = (to: string, port: string) => ({
    kind: "data" as const,
    from: { nodeId: "role", portId: "out-text" },
    to: { nodeId: to, portId: port },
  });
  const common = {
    nodeId: "board",
    title: "选定的角色后处理",
    goal: "仅使用当前正式角色文字。",
    completion: "仅交付当前角色的固定文字",
    participation: "autonomous" as const,
  };
  if (kind === "processor") {
    graph.nodes.push(
      FlowNodeSchema.parse({
        ...common,
        kind: "capability",
        capability: "text-pass@1",
        scopedInputs: {
          budgetBytes: 4096,
          selectors: [
            {
              ...roleSelector,
              consumer: {
                kind: "tool",
                nodeId: "board",
                targetPortId: "in-value",
              },
            },
          ],
        },
      }),
    );
    graph.edges.push(edge("board", "in-value"));
  } else {
    graph.nodes.push(
      FlowNodeSchema.parse({
        ...common,
        kind: "agent",
        modelDefinitionId: QA_BINDINGS.agent,
        allowedNodeIds: ["board-tool"],
        tools: [{ id: "node.execute", version: "1" }],
        scopedInputs: {
          budgetBytes: 4096,
          requestBudgetBytes: 32768,
          selectors: [
            { ...roleSelector, consumer: { kind: "model" } },
            {
              ...roleSelector,
              consumer: {
                kind: "tool",
                nodeId: "board-tool",
                targetPortId: "in-value",
              },
            },
          ],
        },
      }),
    );
    graph.nodes.push(
      FlowNodeSchema.parse({
        nodeId: "board-tool",
        title: "分镜私有文字工具",
        goal: "固化本次输入",
        completion: "只固化当前授权正文",
        participation: "autonomous",
        kind: "capability",
        capability: "text-pass@1",
        toolOf: "board",
      }),
    );
    graph.edges.push(edge("board", "in-text"), edge("board-tool", "in-value"));
  }
  return FlowGraphSchema.parse(graph);
}

it.each(["legacy", "structured"] as const)("D5 production transport local processor %s uses actual zero quote, native scope and original authenticated receipt only", async form => {
  const kind = "processor" as "processor" | "agent";
  const graph = expandedRefreshGraph(kind);
  if (form === "structured") {
    const board = graph.nodes.find(node => node.nodeId === "board")!;
    delete board.capability;
    board.capabilityRef = {kind: "node", id: "text-pass", version: "1"};
  }
  const validation = validateFlowGraph(graph);
  expect(validation.ok, JSON.stringify(validation)).toBe(true);
  let expectedRole = QA_CARD.proposal.role;
  const calls: string[] = [];
  const f = await mount(graph, {
    scopedModel: (url, assets, taskId) => {
      const transport = createScopedAgentFetchTransport(
        (fetch) =>
          createOpenAICompatible({
            name: "fixture-expanded",
            baseURL: url,
            fetch,
          }).chatModel("fixture"),
        fetch,
      );
      return new AgentSdkModel(
        transport.model,
        projectId,
        assets,
        { traceId: "fixture-expanded", taskId },
        undefined,
        transport,
      );
    },
    respond: (raw, res, i) => {
      const frame = JSON.parse(raw);
      const packet = JSON.parse(
        frame.messages.find((m: { role: string }) => m.role === "user").content,
      );
      const target = packet.targets[0].nodeId;
      const stage = ["role", "scene", "prop", "board"].find(
        (k) => target === shapeId(k + "-tool"),
      );
      if (!stage) throw Error("UNEXPECTED_MODEL_TARGET");
      const value =
        stage === "board"
          ? expectedRole
          : QA_CARD.proposal[stage as "role" | "scene" | "prop"];
      expect(raw).toContain(value);
      expect(raw).not.toContain(QA_CARD.privateNote);
      calls.push(stage);
      const receipt = packet.receipts?.at(-1);
      return receipt
        ? sendTool(res, "finish_task", { outputs: receipt.outputRefs }, i)
        : sendTool(res, "execute_node", { targetNodeId: target }, i);
    },
  });
  const waiting = await f.start();
  expect(waiting.task.state).toBe("waiting");
  const c = f.card(shapeId("script")),
    h = HumanTaskInstanceSchema.parse(JSON.parse(String(c.meta.humanTask)));
  const admit = admitHumanTaskSubmission(c, {
    submissionId: "expanded-initial-script",
    expectedRevision: h.revision,
    binding: h.binding,
    value: { kind: "json", data: QA_CARD },
  });
  if (!admit.ok) throw Error(admit.code);
  c.meta.humanTaskPending = JSON.stringify(admit.pending);
  const roleWait = await f.advance(waiting.task);
  expect(roleWait.task.state).toBe("waiting");
  const identity = { projectId, nodeId: shapeId("role") },
    collab = f.host.collaboration(identity)!,
    gate = collab.task.humanGate!;
  await f.host.cooperate({
    ...identity,
    action: "submit",
    taskId: collab.task.taskId,
    waitRevision: collab.task.waitRevision,
    revision: collab.revision,
    eventId: "expanded-initial-role",
    gateId: gate.gateId,
    decision: "approve",
    text: "",
    selectedOutputs: [gate.proposalRefs[0]],
  });
  expect((await f.advance(roleWait.task)).task.state).toBe("completed");
  const run = f.coordinator.store.latest(projectId, f.root)!;
  const delivery = (key: string) =>
    run.stageDeliveries!.find((d) => d.nodeId === shapeId(key) && !d.stale)!;
  const oldRole = delivery("role").outputRefs[0],
    oldBoard = delivery("board").outputRefs[0];
  expect(f.assets.read(projectId, oldBoard.versionId).value).toEqual({
    kind: "text",
    text: expectedRole,
  });
  const requests = calls.length,
    commands = f.observed.length;
  const p = { source: "desktop" as const, id: "expanded-fixture" },
    reader = (id: string) => (id === projectId ? f.file() : null);
  f.db
    .prepare("INSERT INTO settings(key,value) VALUES (?,?)")
    .run(stageWorkspaceFlagKey(projectId), "true");
  const workspace = new StageWorkspaceHost(f.db, {
    readProject: reader,
    isActive: () => true,
    authorize: (x) => ({
      principalId: x.id,
      readBody: true,
      write: true,
      canReadTurn: () => true,
    }),
  });
  const adoption = new StageRevisionHost(f.db, {
    workspace,
    coordinator: f.coordinator,
    readProject: reader,
    confirm: async () => true,
  });
  const target = {
    projectId,
    coordinatorId: f.root,
    nodeId: shapeId("role"),
    stageKey: shapeId("role"),
    identity: { kind: "run" as const, runId: run.taskId },
  };
  const branch = workspace.open(target, p),
    draft = "新角色独立固定正文。";
  const saved = workspace.save(
    {
      ...target,
      branchId: branch.branchId,
      expectedRevision: branch.revision,
      operationId: "expanded-save",
      patch: { draft },
    },
    p,
  );
  const revision = { projectId, revisionId: "expanded-adopt" };
  expect(
    adoption.preview(
      {
        ...target,
        branchId: branch.branchId,
        expectedRevision: saved.revision,
        baseVersionId: oldRole.versionId,
        operationId: revision.revisionId,
      },
      p,
    ).state,
  ).toBe("previewed");
  expect(await adoption.apply(revision, p)).toMatchObject({
    state: "decision_saved",
  });
  expect((await adoption.recover(revision, p)).state).toBe("projected");
  expect(calls).toHaveLength(requests);
  expect(f.observed).toHaveLength(commands);
  const staged = f.coordinator.store.latest(projectId, f.root)!;
  expect(staged.stageRefreshRequired).toEqual([shapeId("board")]);
  const newRole = staged.stageDeliveries!.find(
    (d) => d.nodeId === shapeId("role") && !d.stale,
  )!.outputRefs[0];
  expect(newRole.versionId).not.toBe(oldRole.versionId);
  expect(f.assets.read(projectId, newRole.versionId).value).toEqual({
    kind: "text",
    text: draft,
  });
  expect(f.assets.currentProjectionAvailable(projectId, shapeId("board"))).toBe(
    false,
  );
  scopedDb.db = f.db;
  scopedDb.dir = f.directory;
  const url = "file:///tmp/d5-production-transport-fixture/index.html";
  const wc = Object.assign(new EventEmitter(), {
    mainFrame: { url, detached: false, isDestroyed: () => false },
    getURL: () => url,
    isDestroyed: () => false,
  });
  const w = Object.assign(new EventEmitter(), {
    webContents: wc,
    isVisible: () => true,
    isDestroyed: () => false,
  }) as unknown as BrowserWindow;
  let epoch = 1,
    confirmations = 0,
    dialogs = 0,
    allowed = false,
    mismatch = false;
  const read = (id: string) => {
    const file = reader(id);
    if (!file || !mismatch) return file;
    const copy = structuredClone(file),
      card = copy.nodes.find((n) => n.id === shapeId("board"))!;
    card.params = {
      ...card.params,
      config: JSON.stringify({
        operation: "template",
        template: "not the saved card",
      }),
    };
    return copy;
  };
  const make = () =>
    createSelectiveRefreshServices(f.db, {
      coordinator: f.coordinator,
      readProject: read,
      attachmentEpoch: () => epoch,
      active: (id) => id === projectId,
      getWindow: () => w,
      trustedPages: () => [url],
      trustedEntry: (s) => s === url,
      show: async (_w, opts) => {
        dialogs++;
        expect(opts.defaultId).toBe(0);
        expect(opts.cancelId).toBe(0);
        if (allowed && opts.buttons?.[1] === "确认上述范围及费用上限")
          confirmations++;
        return { response: allowed ? 1 : 0 };
      },
    });
  let prod = make();
  const setupPort = () =>
    publishStageTransportPort(async (action, raw, principal, flags) => {
      if (!isRefreshAction(action)) throw Error("UNEXPECTED_OPERATION");
      return prod.dispatch(action, raw, principal, !!flags?.replay);
    });
  setupPort();
  let api = new LocalAccessService({
    instanceId: randomUUID(),
    appVersion: "d5-fixture",
    exportDirectory: join(f.directory, "refresh-exports"),
    activeProjectId: () => projectId,
  });
  const operation = {
    projectId,
    coordinatorId: f.root,
    runId: run.taskId,
    operationId: "expanded-refresh",
  };
  const key = () => Date.now() + ":" + randomUUID();
  const request = (
    action: string,
    input: unknown,
    actor = "a".repeat(64),
    idempotencyKey?: string,
    clientId = "cli",
  ) =>
    api.dispatch(
      {
        apiVersion: 1,
        operationVersion: 1,
        operationId: "flowStage.refresh." + action,
        requestId: randomUUID(),
        expectedDataStoreId: api.dataStoreId,
        clientId,
        input,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      },
      actor,
    );
  const selected = [shapeId("board")];
  const pre = (id: string) => ({
    ...operation,
    operationId: id,
    selectedNodeIds: selected,
  });
  const changed = { ...operation, operationId: "mismatch-price" };
  mismatch = true;
  // Strict b63 detects mismatched saved scope before even consulting the quote adapter.
  const rejectedSavedScope=await request("preview", pre(changed.operationId));
  expect(rejectedSavedScope.status).toBe("failed")
  expect(rejectedSavedScope.error?.code,JSON.stringify(rejectedSavedScope.error)).toBe("FLOW_REVISION_CONFLICT")

  expect(f.observed).toHaveLength(commands);
  expect(calls).toHaveLength(requests);
  expect(confirmations).toBe(0);
  mismatch = false;
  const declined = { ...operation, operationId: "native-declined" };
  expect(await request("preview", pre(declined.operationId))).toMatchObject({
    status: "completed",
    data: { quote: { kind: "bounded", maxMinorUnits: 0 } },
  });
  const declineKey = key();
  const declinedReply = await request(
    "apply",
    declined,
    "a".repeat(64),
    declineKey,
  );
  expect(declinedReply).toMatchObject({
    status: "completed",
    data: { state: "cancelled" },
  });
  const deniedDialogs = dialogs;
  expect(deniedDialogs).toBeGreaterThan(0);
  expect(confirmations).toBe(0);
  expect(f.observed).toHaveLength(commands);
  expect(calls).toHaveLength(requests);
  epoch++;
  prod = make();
  setupPort();
  expect(
    await request("apply", declined, "a".repeat(64), declineKey),
  ).toMatchObject({ status: "completed", data: declinedReply.data });
  expect(
    await request("inspect", declined, "b".repeat(64), undefined, "mcp"),
  ).toMatchObject({ status: "failed", error: { code: "WORKSPACE_FORBIDDEN" } });
  allowed = true;
  expectedRole = draft;
  const previewReply = await request("preview", pre(operation.operationId));
  const preview = RefreshPreviewResultSchema.parse(previewReply.data);
  expect(preview.plan.approvedCandidate).toEqual(selected);
  expect(preview.quote).toMatchObject({ kind: "bounded", maxMinorUnits: 0 });
  expect(preview.quote.quoteId).toMatch(/^sha256:/);
  expect(
    await request("apply", operation, "b".repeat(64), key(), "mcp"),
  ).toMatchObject({ status: "failed", error: { code: "WORKSPACE_FORBIDDEN" } });
  expect(confirmations).toBe(0);
  expect(dialogs).toBe(deniedDialogs);
  expect(f.observed).toHaveLength(commands);
  const applied = await request("apply", operation, "a".repeat(64), key());
  expect(applied.status, JSON.stringify(applied.error)).toBe("completed");
  const result = RefreshResultSchema.parse(applied.data);
  expect(result.state).toBe("completed");
  expect(confirmations).toBe(1);
  const approvedDialogs = dialogs;
  expect(approvedDialogs).toBeGreaterThan(deniedDialogs);
  // New service/document retains durable original receipt provenance ONLY.
  epoch++;
  prod = make();
  setupPort();
  api = new LocalAccessService({
    instanceId: randomUUID(),
    appVersion: "d5-fixture-reopen",
    exportDirectory: join(f.directory, "refresh-exports"),
    activeProjectId: () => projectId,
  });
  expect(await request("inspect", operation)).toMatchObject({
    status: "completed",
    data: result,
  });
  expect(
    await request("recover", operation, "a".repeat(64), key()),
  ).toMatchObject({ status: "completed", data: result });
  expect(
    await request("recover", operation, "b".repeat(64), key(), "mcp"),
  ).toMatchObject({ status: "failed", error: { code: "WORKSPACE_FORBIDDEN" } });
  expect(confirmations).toBe(1);
  expect(dialogs).toBe(approvedDialogs);
  expect(f.observed).toHaveLength(commands + 1);
  const observed = f.observed.at(-1)!;
  expect(observed.grant.command.targetNodeId).toBe(
    shapeId(kind === "processor" ? "board" : "board-tool"),
  );
  expect(observed.grant.inputs[0].versions[0].ref).toEqual(newRole);
  expect(
    f.assets.read(projectId, result.completed[0].outputRefs[0].versionId).value,
  ).toEqual({ kind: "text", text: draft });
  expect(calls).toHaveLength(requests + (kind === "agent" ? 2 : 0));
  const final = f.coordinator.store.latest(projectId, f.root)!;
  expect(final.state).toBe("completed");
  expect(
    final.reworkHistory?.find((d) => d.nodeId === shapeId("board"))?.outputRefs,
  ).toEqual([oldBoard]);
  for (const k of ["scene", "prop"])
    expect(
      final.stageDeliveries?.find((d) => d.nodeId === shapeId(k))?.outputRefs,
    ).toEqual(delivery(k).outputRefs);
}, 45000);
