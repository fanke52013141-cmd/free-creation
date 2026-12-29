// @vitest-environment jsdom
// Use the production clone and real tldraw store/editor. The database adapter
// uses SQLite on disk; only Electron transport is replaced. This exercises the
// first-open and second-open mount lifecycle, not just the serialized graph.
import { afterEach, expect, it, vi } from "vitest";
import {
  Editor,
  createShapeId,
  createTLStore,
  defaultBindingUtils,
  defaultTools,
} from "tldraw";
import { NodeCardUtil } from "@renderer/canvas/NodeCardShape";
import { CarrierArrowUtil } from "@renderer/canvas/CarrierArrowUtil";
import { createEdge, deriveGraph } from "@renderer/canvas/graph";
import { repairTldrawSnapshot, loadInitialCanvasSnapshot } from "@renderer/canvas/tldrawSnapshotRepair";
import { registerAllNodeTypes } from "./helpers/registerNodes";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { migrateDatabase } from "../src/main/store/db-migrations";
import {
  cloneProject,
  createProject,
  deleteProject,
  openProject,
  saveProject,
} from "../src/main/store/projects.repo";
import { listMedia, saveBufferAsset } from "../src/main/store/media.repo";

const state = vi.hoisted(() => ({ root: "", db: null as unknown }));
vi.mock("../src/main/store/db", () => ({
  getDb: () => state.db,
  getDataDir: () => state.root,
  getProjectsDir: () => join(state.root, "projects"),
}));
const shapeUtils = [NodeCardUtil, CarrierArrowUtil];
function newEditor() {
  return new Editor({
    store: createTLStore({ shapeUtils, bindingUtils: defaultBindingUtils }),
    shapeUtils,
    bindingUtils: defaultBindingUtils,
    tools: defaultTools,
    initialState: "select",
    getContainer: () => document.createElement("div"),
  });
}
registerAllNodeTypes();
let db: DatabaseSync | undefined;
const editors: Editor[] = [];
afterEach(() => {
  // Preserve the original assertion/stack on a failing mount; explicit
  // disposal is also asserted below for each successful open.
  for (const editor of editors.splice(0)) {
    try {
      editor.dispose();
    } catch {
      // A red regression may already have damaged the Editor's state.
    }
  }
  db?.close();
  db = undefined;
  state.db = null;
  if (state.root) rmSync(state.root, { recursive: true, force: true });
  state.root = "";
});

it("clones independent graph and media, keeps mounted page state usable, closes and reopens", async () => {
  state.root = mkdtempSync(join(tmpdir(), "fc-clone-renderer-"));
  db = new DatabaseSync(join(state.root, "db.sqlite"));
  const sqlite = db;
  state.db = {
    prepare: (sql: string) => sqlite.prepare(sql),
    get inTransaction() {
      return sqlite.isTransaction;
    },
    transaction: (fn: () => unknown) => {
      const run = () => {
        sqlite.exec("BEGIN");
        try {
          const result = fn();
          sqlite.exec("COMMIT");
          return result;
        } catch (error) {
          sqlite.exec("ROLLBACK");
          throw error;
        }
      };
      return Object.assign(run, { immediate: run });
    },
  };
  migrateDatabase({
    exec: (sql) => sqlite.exec(sql),
    pragma: (s, o) =>
      o?.simple
        ? (sqlite.prepare("PRAGMA " + s).get() as { user_version: number })
            .user_version
        : sqlite.exec("PRAGMA " + s),
  });
  const p = createProject("源项目");
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGPgUbI48ewfAAb7AxNTUVZ7AAAAAElFTkSuQmCC",
    "base64",
  );
  const asset = await saveBufferAsset(p.id, png, ".png", "source.png");
  const source = newEditor();
  editors.push(source);
  const a = createShapeId("original-a");
  const b = createShapeId("original-b");
  source.createShape({
    id: a,
    type: "node-card",
    x: 100,
    y: 100,
    props: { nodeType: "text", title: "A", text: "PACKAGED-GRAPH-READBACK" },
  });
  source.createShape({
    id: b,
    type: "node-card",
    x: 480,
    y: 100,
    props: { nodeType: "text", title: "B" },
  });
  expect(
    createEdge(
      source,
      { shapeId: a, portId: "out-text" },
      { shapeId: b, portId: "in-text" },
      false,
    ),
  ).toBe(true);
  const graph = deriveGraph(source);
  expect(graph.nodes).toHaveLength(2);
  expect(graph.edges).toHaveLength(1);
  const sourcePageId = source.getCurrentPageId();
  const sourceSnapshot = source.store.getStoreSnapshot("document");
  expect(
    saveProject({ id: p.id, graph, tldrawSnapshot: sourceSnapshot }),
  ).toEqual({ graphVersion: 1 });

  const copy = cloneProject(p.id, "副本");
  expect(copy.id).not.toBe(p.id);
  const cloned = openProject(copy.id)!;
  expect(cloned.nodes.map((n) => n.id)).not.toContain(a);
  expect(cloned.nodes.map((n) => n.id)).not.toContain(b);
  expect(cloned.edges.map((e) => e.id)).not.toContain(graph.edges[0].id);
  const copySnapshot = cloned.tldrawSnapshot as typeof sourceSnapshot;
  const oldBindings = Object.keys(sourceSnapshot.store).filter((id) =>
    id.startsWith("binding:"),
  );
  expect(oldBindings).toHaveLength(2);
  for (const id of oldBindings) expect(copySnapshot.store[id]).toBeUndefined();
  const copyMedia = await listMedia(copy.id);
  expect(copyMedia).toHaveLength(1);
  expect(copyMedia[0].id).not.toBe(asset.id);
  expect(deleteProject(p.id)).toBe(true);
  expect(readFileSync(join(state.root, copyMedia[0].path))).toEqual(png);
  expect(existsSync(join(state.root, asset.path))).toBe(false);
  source.dispose();
  editors.splice(editors.indexOf(source), 1);

  // A fresh workbench mounts an Editor before loading its saved document.
  // Assert page state immediately, before unrelated signals can recompute it.
  for (let attempt = 0; attempt < 2; attempt++) {
    const mounted = newEditor();
    editors.push(mounted);
    const saved = openProject(copy.id)!;
    mounted.store.loadStoreSnapshot(
      mounted.store.migrateSnapshot(
        repairTldrawSnapshot(saved.tldrawSnapshot) as never,
      ),
    );
    expect(mounted.getCurrentPageState()?.id).toBe(
      "instance_page_state:" + sourcePageId,
    );
    expect(mounted.getCurrentPageId()).toBe(sourcePageId);
    expect(
      mounted.getCurrentPageShapes().filter((s) => s.type === "node-card"),
    ).toHaveLength(2);
    const recovered = deriveGraph(mounted);
    expect(recovered.edges).toHaveLength(1);
    expect(
      recovered.nodes.some(
        (n) =>
          n.content.kind === "text" &&
          n.content.text === "PACKAGED-GRAPH-READBACK",
      ),
    ).toBe(true);
    mounted.select(recovered.nodes[0].id as typeof a);
    expect(mounted.getSelectedShapeIds()).toHaveLength(1);
    mounted.setHintingShapes([]);
    mounted.dispose();
    editors.splice(editors.indexOf(mounted), 1);
  }
});

it("N05 loading a saved document is not an undoable edit in the next session", () => {
  const first = newEditor(), next = newEditor();
  editors.push(first, next);
  const id = createShapeId("saved-json");
  first.createShape({ id, type: "node-card", props: { nodeType:"json", text:'{"prior":"A"}' } });
  first.markHistoryStoppingPoint("json-body");
  first.updateShape({ id, type:"node-card", props:{ text:'{"next":"B"}' } });
  first.undo();
  expect((first.getShape(id)!.props as {text:string}).text).toBe('{"prior":"A"}');
  first.redo();
  loadInitialCanvasSnapshot(next, first.store.getStoreSnapshot("document"));
  next.undo();
  expect((next.getShape(id)!.props as {text:string}).text).toBe('{"next":"B"}');
});
