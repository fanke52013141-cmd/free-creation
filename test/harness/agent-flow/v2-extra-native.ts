// Native integration checks for the remaining E6 rows. The only injected
// service is local and deterministic; production IPC and SQLite stay real.
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { join, sep } from 'node:path'
import { readFileSync, realpathSync } from 'node:fs'
import { getDb } from '../../../src/main/store/db'
import { FlowAssetStore } from '../../../src/main/agent-flow/asset-store'
import { openProject } from '../../../src/main/store/projects.repo'
import { CoordinationStore } from '../../../src/main/agent-flow/coordination-store'
import type { FlowAgentView } from '../../../src/shared/agent-flow/desktop-tasks'
import type { BrowserWindow } from 'electron'
import type { SqliteModelHost } from '../../../src/main/model-host/sqlite-model-host'
import { readRoundCommands, type RoundCommand } from './v2-round-binding'
import type { createRoundBindingFixture } from './v2-round-binding'
import { reviewGraph, roundGraph } from './v2-extra-scenarios'

type Surface = 'GUI' | 'CLI' | 'MCP'
type AccessWire = {
  status: string
  error?: { code: string }
  data?: { task?: FlowAgentView; refs?: unknown[] }
}
type Call = (
  surface: Exclude<Surface, 'GUI'>,
  op: string,
  input: Record<string, unknown>
) => Promise<AccessWire>

export async function prepareExtraImageFixture(host: SqliteModelHost, projectId: string) {
  const { createRoundBindingFixture } = await import('./v2-round-binding')
  return createRoundBindingFixture(
    host,
    getDb(),
    projectId,
    process.env.CANVAS_AGENT_FIXTURE_BASE_URL!
  )
}

export async function verifyExtraRoutes(
  window: BrowserWindow,
  projectId: string,
  directory: string,
  call: Call,
  imageFixture: Awaited<ReturnType<typeof createRoundBindingFixture>>,
  record: (entry: Record<string, unknown>) => void
): Promise<void> {
  const db = getDb(),
    store = new CoordinationStore(db),
    assets = new FlowAssetStore(db, openProject)
  const count = (): number =>
    (
      db.prepare('SELECT count(*) AS n FROM flow_commands WHERE project_id=?').get(projectId) as {
        n: number
      }
    ).n
  const mount = async (
    key: string,
    compiled: ReturnType<typeof roundGraph>['compiled']
  ): Promise<string> => {
    assert.deepEqual(compiled.runtimeErrors, [])
    const root = compiled.coordinatorNodeId
    await window.webContents.executeJavaScript(`(async()=>{
      const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor;
      const {createEdge}=await import('/src/canvas/graph.ts');
      const {ensureCanvasSaved}=await import('/src/canvas/flow-asset-actions.ts');
      const gateway=(await import('/src/stores/gateway.ts')).useGatewayStore;
      await gateway.getState().load(true);
      for(const n of ${JSON.stringify(compiled.nodes)}){
        let config=JSON.parse(n.config);
        if(n.id===${JSON.stringify('shape:' + key + '-a')})config={...config,operation:'pass',valueType:'string',fallback:${JSON.stringify(key)}};
        if(n.type==='image-gen')config={...config,count:1,size:'1024x1024',retry:{maxRetries:0}};
        if(n.id===${JSON.stringify(root)})config={...config,modelDefinitionId:'agent-test-model'};
        editor.createShape({id:n.id,type:'node-card',x:n.x,y:n.y,props:{nodeType:n.type,title:n.title,text:n.text,config:JSON.stringify(config)}});
      }
      for(const e of ${JSON.stringify(compiled.edges)})if(!createEdge(editor,{shapeId:e.from.nodeId,portId:e.from.portId},{shapeId:e.to.nodeId,portId:e.to.portId}))throw Error('E6_EDGE_INVALID');
      await ensureCanvasSaved();const b=editor.getShapePageBounds(${JSON.stringify(root)});if(!b)throw Error('E6_ROOT_MISSING');editor.zoomToBounds(b,{inset:20});
    })()`)
    return root
  }
  const start = async (
    surface: Surface,
    root: string,
    failExpected = false
  ): Promise<FlowAgentView> => {
    if (surface === 'GUI') {
      await window.webContents.executeJavaScript(
        `(async()=>{for(let i=0;i<100;i++){const b=document.querySelector('[data-node-id="${root}"] .node-standard-primary');if(b&&!b.disabled){b.click();return}await new Promise(r=>setTimeout(r,80))}throw Error('E6_ROOT_BUTTON_UNAVAILABLE')})()`
      )
    } else {
      const result = await call(surface, 'flowAgent.run', {
        projectId,
        nodeId: root,
        action: 'start'
      })
      if (!failExpected) {
        assert.equal(result.status, 'completed', result.error?.code)
        assert.equal(result.data?.task?.state, 'completed')
      } else assert.notEqual(result.data?.task?.state, 'completed')
    }
    const task = (await window.webContents.executeJavaScript(`(async()=>{for(let i=0;i<650;i++){
      const r=await window.api.inspectFlowAgent(${JSON.stringify({ projectId, nodeId: root })});if(!r.ok)throw Error(r.error.code);
      if(r.data?.state==='completed'||(r.data&&['blocked','failed','waiting','unknown'].includes(r.data.state)))return r.data;
      await new Promise(r=>setTimeout(r,120))}throw Error('E6_ROOT_TIMEOUT')})()`)) as FlowAgentView
    await window.webContents
      .executeJavaScript(`(async()=>{const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor;
      for(let i=0;i<150;i++){if(editor.getShape(${JSON.stringify(root)}).props.exec!=='running')break;if(i===149)throw Error('E6_RENDERER_SETTLEMENT_TIMEOUT');await new Promise(r=>setTimeout(r,80));}
      await (await import('/src/canvas/flow-asset-actions.ts')).ensureCanvasSaved();})()`)
    if (failExpected)
      assert.ok(
        ['blocked', 'failed'].includes(task.state),
        'E6_EMPTY_RETURN_NOT_FAILED:' + task.state + ':' + task.code
      )
    else assert.equal(task.state, 'completed', task.code)
    return task
  }
  const reconcile = async (
    root: string,
    task: FlowAgentView,
    expectedRefs: unknown[]
  ): Promise<void> => {
    const before = count()
    for (const surface of ['CLI', 'MCP'] as const) {
      const result = await call(surface, 'flowAgent.run', {
        projectId,
        nodeId: root,
        action: 'reconcile',
        eventId: randomUUID(),
        expectedTaskId: task.taskId,
        expectedWaitRevision: task.waitRevision
      })
      assert.equal(result.status, 'completed', result.error?.code)
      assert.equal(result.data?.task?.taskId, task.taskId)
      assert.deepEqual(result.data?.refs, expectedRefs)
    }
    assert.equal(count(), before)
  }
  const decode = (
    c: RoundCommand
  ): {
    code?: string
    outputRefs: import('../../../src/shared/agent-flow/asset-ref').AgentFlowAssetRef[]
  } => JSON.parse(c.receipt_json)
  const receiptHashes = (commands: RoundCommand[]) =>
    commands.map((c) => createHash('sha256').update(c.receipt_json).digest('hex'))
  const verifyIdentity = (commands: RoundCommand[]) => {
    assert.ok(commands.every((c) => c.admitted === 1))
    assert.equal(new Set(commands.map((c) => c.command_id)).size, commands.length)
    assert.equal(new Set(commands.map((c) => c.task_id)).size, commands.length)
    assert.equal(new Set(commands.map((c) => c.run_id)).size, commands.length)
  }
  for (const surface of ['GUI', 'CLI', 'MCP'] as const) {
    const rounds: Record<string, unknown>[] = []
    for (const reverse of [false, true]) {
      const key = 'v2-round-skip' + (reverse ? '-reverse' : '') + '-' + surface.toLowerCase()
      const node = (part: string): string => 'shape:' + key + '-' + part
      const root = await mount(key, roundGraph(key, reverse).compiled)
      imageFixture.arm(node('image'), reverse)
      const task = await start(surface, root)
      const transitionCommand = imageFixture.finish()
      const run = store.byTask(projectId, task.taskId)!
      const commands = readRoundCommands(db, projectId, node('image'))
      assert.equal(commands.length, 2)
      verifyIdentity(commands)
      const children = run.children.filter((c) => c.nodeId === node('image'))
      assert.deepEqual(
        children.map((c) => [c.round, c.state]),
        reverse
          ? [
              [1, 'completed'],
              [2, 'skipped']
            ]
          : [
              [1, 'skipped'],
              [2, 'completed']
            ]
      )
      assert.deepEqual(
        children.map((c) => c.taskId),
        commands.map((c) => c.task_id)
      )
      assert.deepEqual(
        commands.map((c) => c.state),
        reverse ? ['committed', 'skipped'] : ['skipped', 'committed']
      )
      assert.equal(transitionCommand, commands[0].command_id)
      const skip = commands[reverse ? 1 : 0],
        commit = commands[reverse ? 0 : 1]
      assert.equal(decode(skip).code, 'FLOW_EXECUTION_SKIPPED')
      assert.deepEqual(decode(skip).outputRefs, [])
      const refs = decode(commit).outputRefs
      assert.equal(refs.length, 1)
      const v = assets.read(projectId, refs[0].versionId).value
      assert.equal(v.kind, 'image')
      if (v.kind !== 'image') throw Error('E6_IMAGE_WRONG_KIND')
      // Actual gateway writes owned bytes, rather than an in-memory success.
      const owned = realpathSync(join(directory, v.mediaPath))
      assert.ok(owned.startsWith(realpathSync(join(directory, 'projects', projectId)) + sep))
      assert.equal(v.contentSha256, createHash('sha256').update(readFileSync(owned)).digest('hex'))
      assert.equal(
        JSON.parse(readFileSync(join(directory, key + '-image-request.json'), 'utf8')).requests,
        1
      )
      if (reverse) {
        assert.deepEqual(
          run.outputs,
          run.children.find((c) => c.nodeId === node('active'))!.outputs
        )
        assert.ok(!run.outputs.some((ref) => ref.versionId === refs[0].versionId))
      } else assert.deepEqual(run.outputs, refs)
      await reconcile(root, task, run.outputs)
      rounds.push({
        order: reverse ? 'committed-then-skipped' : 'skipped-then-committed',
        taskId: task.taskId,
        rootNodeId: root,
        waitRevision: task.waitRevision,
        rootState: run.state,
        runIds: commands.map((c) => c.run_id),
        commandIds: commands.map((c) => c.command_id),
        childTasks: children.map((c) => c.taskId),
        commandStates: commands.map((c) => c.state),
        commandReceiptHashes: receiptHashes(commands),
        imageSha256: v.contentSha256,
        supplierRequests: 1,
        skipRefCount: 0,
        imageVersion: refs[0].versionId,
        imageRef: refs[0],
        targetNodeId: node('image'),
        exit: run.outputs,
        transitionCommand
      })
    }
    record({ surface, scenario: 'round-skip', rounds, reconciled: ['CLI', 'MCP'] })

    const reviews: Record<string, unknown>[] = []
    for (const empty of [false, true]) {
      const key = 'v2-rework' + (empty ? '-empty' : '') + '-' + surface.toLowerCase(),
        node = (part: string): string => 'shape:' + key + '-' + part
      const root = await mount(key, reviewGraph(key).compiled)
      const task = await start(surface, root, empty)
      const run = store.byTask(projectId, task.taskId)!
      const writes = readRoundCommands(db, projectId, node('tool')),
        sink = readRoundCommands(db, projectId, node('sink'))
      assert.equal(writes.length, 2)
      verifyIdentity(writes)
      assert.ok(writes.every((c) => c.state === 'committed'))
      const old = decode(writes[0]).outputRefs,
        next = decode(writes[1]).outputRefs
      assert.equal(old.length, 1)
      assert.equal(next.length, 1)
      assert.notEqual(old[0].versionId, next[0].versionId)
      const cycle = run.reviews!.find((c) => c.nodeId === node('review'))!
      assert.equal(cycle.round, 1)
      assert.equal(cycle.reworkTaskId, writes[1].task_id)
      assert.deepEqual(cycle.originalInputs, old)
      assert.equal(
        run.children.find((c) => c.nodeId === node('writer'))!.effectiveInputPlan?.receipt.scope
          .round,
        2
      )
      const audit = JSON.parse(readFileSync(join(directory, key + '-supplier.json'), 'utf8'))
      assert.equal(audit.starts, 2)
      if (!empty) {
        assert.equal(cycle.state, 'passed')
        assert.equal(cycle.decision?.passed, true)
        assert.deepEqual(cycle.decision?.subjects, next)
        assert.deepEqual(run.outputs, [...next, ...decode(sink[0]).outputRefs])
        assert.ok(!run.outputs.some((ref) => ref.versionId === old[0].versionId))
        assert.equal(sink.length, 1)
        assert.equal(sink[0].state, 'committed')
        const called = JSON.parse(
          (
            db
              .prepare('SELECT command_json FROM flow_commands WHERE project_id=? AND command_id=?')
              .get(projectId, sink[0].command_id) as { command_json: string }
          ).command_json
        )
        assert.deepEqual(
          called.inputs.flatMap((i: { assets: unknown[] }) => i.assets),
          next
        )
        assert.deepEqual(audit, { starts: 2, finishes: 2, reviews: 2, emptyAttempts: 0 })
        await reconcile(root, task, run.outputs)
      } else {
        assert.equal(sink.length, 0)
        assert.deepEqual(run.outputs, [])
        assert.ok(cycle.state !== 'passed')
        assert.equal(task.code, 'AGENT_MODEL_FAILED')
        assert.equal(audit.finishes, 1)
        assert.equal(audit.reviews, 1)
        assert.ok(audit.emptyAttempts > 0)
        const child = run.children.find((c) => c.nodeId === node('writer'))!
        assert.deepEqual(child.outputs, [])
        assert.ok(
          !run.stageDeliveries?.some(
            (d) => !d.stale && d.taskId === writes[1].task_id && d.outputRefs.length
          )
        )
      }
      reviews.push({
        case: empty ? 'rework-empty-rejected' : 'rework-valid',
        taskId: task.taskId,
        state: run.state,
        audit,
        oldRefs: old,
        currentRefs: next,
        reviewedRefs: cycle.state === 'passed' ? cycle.decision?.subjects : [],
        downstreamInputRefs: empty ? [] : next,
        exit: run.outputs,
        downstreamCommands: sink.length,
        commandIds: writes.map((c) => c.command_id),
        reviewState: cycle.state,
        rootCode: task.code,
        commandStates: writes.map((c) => c.state),
        commandReceiptHashes: receiptHashes(writes),
        rootNodeId: root,
        waitRevision: task.waitRevision,
        runIds: writes.map((c) => c.run_id),
        childTasks: writes.map((c) => c.task_id),
        downstreamCommandIds: sink.map((c) => c.command_id),
        toolNodeId: node('tool'),
        sinkNodeId: node('sink')
      })
    }
    record({ surface, scenario: 'rework-and-empty', reviews, reconciled: ['CLI', 'MCP'] })
  }
}

export async function verifyExtraReopen(
  window: BrowserWindow,
  projectId: string,
  directory: string,
  call: Call
) {
  // Reads the actually serialized preceding process report. Every reference
  // and command is independently looked up against the reopened DB/renderer.
  const matrix = JSON.parse(
    readFileSync(join(directory, 'v2-routing-partial.json'), 'utf8')
  ) as Array<{
    surface: Surface
    scenario: string
    rounds?: Array<Record<string, unknown>>
    reviews?: Array<Record<string, unknown>>
  }>
  assert.equal(matrix.length, 6)
  const db = getDb(),
    store = new CoordinationStore(db)
  const count = (): number =>
    (
      db.prepare('SELECT count(*) AS n FROM flow_commands WHERE project_id=?').get(projectId) as {
        n: number
      }
    ).n
  const before = count(),
    results: Record<string, unknown>[] = []
  for (const row of matrix) {
    for (const sub of row.rounds ?? row.reviews ?? []) {
      const root = String(sub.rootNodeId),
        taskId = String(sub.taskId),
        phase = sub.rootState ?? sub.state
      const graph = store.byTask(projectId, taskId)!
      assert.equal(graph.nodeId, root)
      assert.equal(graph.state, phase)
      assert.deepEqual(graph.outputs, sub.exit)
      const target = String(sub.targetNodeId ?? sub.toolNodeId)
      const actualCommands = readRoundCommands(db, projectId, target)
      assert.deepEqual(
        actualCommands.map((c) => c.state),
        sub.commandStates
      )
      assert.deepEqual(
        actualCommands.map((c) => createHash('sha256').update(c.receipt_json).digest('hex')),
        sub.commandReceiptHashes
      )
      assert.deepEqual(
        readRoundCommands(db, projectId, target).map((c) => c.command_id),
        sub.commandIds
      )
      assert.deepEqual(
        readRoundCommands(db, projectId, target).map((c) => c.run_id),
        sub.runIds
      )
      const ui = (await window.webContents.executeJavaScript(`(async()=>{
        const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor;
        const root=editor.getShape(${JSON.stringify(root)});if(!root)throw Error('E6_REOPEN_ROOT_MISSING');
        const active=await window.api.inspectFlowAgent(${JSON.stringify({ projectId, nodeId: root })});if(!active.ok)throw Error(active.error.code);
        return {task:active.data,result:JSON.parse(root.meta.nodeResult||'null')};
      })()`)) as { task: FlowAgentView; result?: { taskId: string; refs: unknown[] } }
      assert.equal(ui.task.taskId, taskId)
      assert.equal(ui.task.state, phase)
      if (phase === 'completed') {
        assert.equal(ui.result?.taskId, taskId)
        assert.deepEqual(ui.result?.refs, sub.exit)
      } else assert.ok(!ui.result?.refs?.length)
      const transportResults: Record<string, unknown>[] = []
      for (const surface of ['CLI', 'MCP'] as const) {
        const result = await call(surface, 'flowAgent.run', {
          projectId,
          nodeId: root,
          action: 'reconcile',
          eventId: randomUUID(),
          expectedTaskId: taskId,
          expectedWaitRevision: ui.task.waitRevision
        })
        if (phase === 'completed') {
          assert.equal(result.status, 'completed', result.error?.code)
          assert.equal(result.data?.task?.taskId, taskId)
          assert.deepEqual(result.data?.refs, sub.exit)
        } else {
          assert.notEqual(result.data?.task?.state, 'completed')
          assert.ok(!result.data?.refs?.length)
          if (result.data?.task) assert.equal(result.data.task.taskId, taskId)
          else assert.ok(result.error?.code, 'E6_EMPTY_READBACK_NO_ERROR')
          assert.deepEqual(store.byTask(projectId, taskId)!.outputs, [])
        }
        transportResults.push({
          surface,
          status: result.status,
          expectedTaskId: taskId,
          taskId: result.data?.task?.taskId ?? null,
          state: result.data?.task?.state ?? null,
          refs: result.data?.refs ?? [],
          code: result.error?.code
        })
      }
      assert.deepEqual(
        readRoundCommands(db, projectId, target).map((c) => c.command_id),
        sub.commandIds
      )
      if (sub.sinkNodeId)
        assert.deepEqual(
          readRoundCommands(db, projectId, String(sub.sinkNodeId)).map((c) => c.command_id),
          sub.downstreamCommandIds
        )
      results.push({
        surface: row.surface,
        scenario: row.scenario,
        case: sub.order ?? sub.case,
        taskId,
        rootNodeId: root,
        state: phase,
        commandIds: sub.commandIds,
        runIds: sub.runIds,
        commandStates: actualCommands.map((c) => c.state),
        commandReceiptHashes: actualCommands.map((c) =>
          createHash('sha256').update(c.receipt_json).digest('hex')
        ),
        gui: { taskId: ui.task.taskId, state: ui.task.state, refs: ui.result?.refs ?? [] },
        transports: transportResults
      })
    }
  }
  assert.equal(results.length, 12)
  assert.equal(count(), before)
  return { projectId, reopen: true, results, commandsBefore: before, commandsAfter: count() }
}
