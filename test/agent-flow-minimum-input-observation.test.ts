// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  FlowGraphSchema,
  validateFlowGraph,
} from "../src/shared/agent-flow/flow-graph";
import type { FlowCommandReceipt } from "../src/shared/agent-flow/commands";
import { AgentSdkModel } from "../src/main/agent-flow/runtime-model";
import { createScopedAgentFetchTransport } from "../src/main/agent-flow/scoped-model-input";
import {
  agent,
  allowed,
  internal,
  mount,
  projectId,
  scopedGraph,
  shapeId,
  sink,
} from "./helpers/agent-flow-minimum-input-fixture";

type Resolver = ConstructorParameters<typeof AgentSdkModel>[2];
function sdk(url: string, assets: Resolver, taskId: string) {
  const transport = createScopedAgentFetchTransport(
    (fetch) =>
      createOpenAICompatible({
        name: "fixture-local",
        baseURL: url,
        fetch,
      }).chatModel("fixture"),
    fetch,
  );
  return new AgentSdkModel(
    transport.model,
    projectId,
    assets,
    { traceId: "scope-observation", taskId },
    undefined,
    transport,
  );
}
const selected = "FIXTURE_TOOL_SELECTED_被观察";
const notSelected = "FIXTURE_TOOL_OWNED_PRIVATE_不应进入模型或下游";
const writerPrivate = "FIXTURE_WRITER_PRIVATE_DISALLOWED";
const writerValue = {
  kind: "json" as const,
  data: {
    evidence: allowed,
    private: writerPrivate,
    toolPayload: { selected, notSelected },
  },
};

function graph(
  caseName: "declared" | "default" | "foreign" | "missing" | "unused",
) {
  const g = FlowGraphSchema.parse(scopedGraph());
  const specialist = g.nodes.find((node) => node.nodeId === agent)!;
  const consumer = g.nodes.find((node) => node.nodeId === sink)!;
  g.edges.find(
    (edge) => edge.from.nodeId === agent && edge.to.nodeId === sink,
  )!.from.portId = "out-json";
  for (const sel of specialist.scopedInputs!.selectors) {
    if (sel.consumer.kind === "tool") {
      sel.path = "toolPayload";
      sel.as = "json";
    }
  }
  consumer.scopedInputs!.selectors[0].sourcePortId = "out-json";
  consumer.scopedInputs!.selectors[0].path = "selected";
  if (caseName === "unused") {
    const secondTool = "qa-owned-unused-tool";
    specialist.allowedNodeIds!.push(secondTool);
    const reference = g.nodes.find((node) => node.nodeId === internal)!;
    g.nodes.push({ ...reference, nodeId: secondTool, title: secondTool });
    // This is a real authorized secondary route, but the model chooses not to invoke it.
    const edge = g.edges.find((edge) => edge.to.nodeId === internal)!;
    g.edges.push({ ...edge, to: { ...edge.to, nodeId: secondTool } });
    const selection = specialist.scopedInputs!.selectors.find(
      (item) => item.consumer.kind === "tool",
    )!;
    specialist.scopedInputs!.selectors.push({
      ...selection,
      consumer: { kind: "tool", nodeId: secondTool, targetPortId: "in-value" },
    });
    specialist.scopedInputs!.observations = [
      {
        toolNodeId: secondTool,
        sourcePortId: "out-value",
        path: "selected",
        required: true,
        as: "text",
      },
    ];
  } else if (caseName !== "default") {
    specialist.scopedInputs!.observations = [
      {
        toolNodeId: caseName === "foreign" ? sink : internal,
        sourcePortId: "out-value",
        path: caseName === "missing" ? "absent" : "selected",
        required: true,
        as: "text",
      },
    ];
  }
  return g;
}
function checkWire(raw: string): void {
  expect(raw).not.toContain(notSelected);
  expect(raw).not.toContain(writerPrivate);
}
describe("Independent optional tool observation across real HTTP turns", () => {
  it("declared allowed field appears exactly once and only after a committed owned tool receipt", async () => {
    const f = await mount(graph("declared"), { scopedModel: sdk });
    const completed = await f.submit(writerValue);
    expect(completed.task.state).toBe("completed");
    expect(completed.outputs["out-text"]).toEqual({
      kind: "text",
      text: selected,
    });
    expect(f.requests).toHaveLength(2);
    expect(f.requests[0].payload.observedOutputs).toEqual([]);
    expect(f.requests[0].raw).not.toContain(selected);
    f.requests.forEach((request) => checkWire(request.raw));
    expect(f.requests[1].payload.observedOutputs).toMatchObject([
      {
        sourcePortId: "out-value",
        path: "selected",
        value: { kind: "text", text: selected },
      },
    ]);
    expect(f.requests[1].payload.observedOutputs as unknown[]).toHaveLength(1);
    const receipt = (f.requests[1].payload.receipts as FlowCommandReceipt[])[0];
    expect(receipt).toMatchObject({
      state: "committed",
      targetNodeId: shapeId(internal),
    });
    const fixed = f.assets.read(projectId, receipt.outputRefs[0].versionId);
    // The tool genuinely produced a private sibling field. A partial placeholder would fake this test.
    expect(fixed.value).toEqual({
      kind: "json",
      data: { selected, notSelected },
    });
    const next = f.observed.find(
      (row) => row.grant.command.targetNodeId === shapeId(sink),
    )!;
    expect(next.grant.inputs[0].versions[0].ref).toEqual(fixed.ref);
    expect(next.grant.inputs[0].versions[0].value).toEqual({
      kind: "text",
      text: selected,
    });
  });

  it.each(["default", "unused"] as const)(
    "%s: an absent or unexecuted observation cannot recreate a tool value",
    async (caseName) => {
      const f = await mount(graph(caseName), { scopedModel: sdk });
      const result = await f.submit(writerValue);
      expect(result.task.state).toBe("completed");
      expect(f.requests).toHaveLength(2);
      for (const frame of f.requests) {
        checkWire(frame.raw);
        expect(frame.raw).not.toContain(selected);
        expect(frame.payload.observedOutputs).toEqual([]);
      }
      if (caseName === "unused")
        expect(
          f.observed.map((row) => row.grant.command.targetNodeId),
        ).not.toContain(shapeId("qa-owned-unused-tool"));
    },
  );

  it("wrong owner is statically refused, and a missing required field of a real committed receipt blocks before HTTP round two", async () => {
    expect(validateFlowGraph(graph("foreign")).ok).toBe(false);
    const f = await mount(graph("missing"), { scopedModel: sdk });
    const verdict = await f
      .submit(writerValue)
      .catch((error: { code?: string }) => ({ error: error.code }));
    expect("task" in verdict && verdict.task.state === "completed").toBe(false);
    expect(f.requests).toHaveLength(1);
    expect(
      f.observed.find(
        (row) => row.grant.command.targetNodeId === shapeId(internal),
      )?.receipt.state,
    ).toBe("committed");
    expect(
      f.observed.find(
        (row) => row.grant.command.targetNodeId === shapeId(sink),
      ),
    ).toBeUndefined();
  });
});
