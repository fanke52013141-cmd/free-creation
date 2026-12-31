// F6 对话外部接入测试：chat.read / chat.messages 服务读取、chat.patch 规划器
// 会话/消息操作矩阵（与 GUI 同一 chat-data 函数）。发送经 node.execute（需要
// 真实模型），其外部协议已在 run-access 测试覆盖。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { rethrowNativeListenFailure } from './helpers/native-ipc-diagnostic'
import { startLocalAccessServer, type LocalAccessServer } from '../src/main/agent-access/server'
import type { CanvasNode } from '../src/shared/types'
import { closeDb, getDataDir } from '../src/main/store/db'
import { createProject, openProject, saveProject } from '../src/main/store/projects.repo'
import { LocalAccessService } from '../src/main/agent-access/service'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import { ChatPatchOpsSchema } from '../src/shared/agent-access/chat-ops'
import { planChatPatch } from '../src/renderer/src/canvas/chat-patch'

let directory: string
let service: LocalAccessService
let active: string | null
const events: any[] = []
const originalDirectory = process.env.CANVAS_DATA_DIR
const key = () => `${Date.now()}:${randomUUID()}`

function call(operationId: string, input: unknown = {}, idempotencyKey?: string) {
  return service.dispatch({
    apiVersion: 1,
    operationVersion: 1,
    operationId,
    input,
    requestId: randomUUID(),
    expectedDataStoreId: service.dataStoreId,
    ...(idempotencyKey ? { idempotencyKey } : {})
  })
}

function chatNode(id: string, text: string): CanvasNode {
  return {
    id: `shape:${id}`,
    type: 'chat',
    contractVersion: 1,
    title: '对话',
    x: 0,
    y: 0,
    w: 340,
    h: 260,
    ports: [],
    params: { config: JSON.stringify({ modelKey: 'test-model' }) },
    content: { kind: 'text', text },
    exec: { status: 'idle' },
    meta: { source: 'input', createdAt: 1 }
  }
}

const SEED_CHAT = JSON.stringify({
  system: '你是测试助手',
  modelKey: 'test-model',
  messages: [],
  temperature: 0.7,
  maxTokens: 4096,
  conversations: [
    {
      id: 'conv-1',
      title: '第一轮',
      messages: [
        { role: 'user', content: '你好' },
        { role: 'assistant', content: '你好！有什么可以帮你？' },
        { role: 'user', content: '画一张图', intent: 'image' }
      ],
      createdAt: 1,
      updatedAt: 2
    }
  ],
  activeConversationId: 'conv-1'
})

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'canvas-chat-access-test-'))
  process.env.CANVAS_DATA_DIR = directory
  active = null
  events.length = 0
  setGatewayEventSink({
    emit: (event) => {
      if (event) events.push(event)
    }
  })
  service = new LocalAccessService({
    instanceId: randomUUID(),
    appVersion: 'test',
    exportDirectory: join(getDataDir(), 'agent-exports'),
    activeProjectId: () => active
  })
})

afterEach(() => {
  closeDb()
  setGatewayEventSink(null)
  process.env.CANVAS_DATA_DIR = originalDirectory
  if (originalDirectory === undefined) delete process.env.CANVAS_DATA_DIR
  if (
    resolve(directory, '..') !== resolve(tmpdir()) ||
    !basename(directory).startsWith('canvas-chat-access-test-')
  )
    throw new Error('CHAT_ACCESS_TEST_CLEANUP_OUTSIDE_ISOLATION')
  rmSync(directory, { recursive: true, force: true })
})

describe('local Agent chat access', () => {
  it('reads conversation directory without message bodies and messages with explicit bodies', async () => {
    const p = createProject('读对话')
    saveProject({ id: p.id, graph: { nodes: [chatNode('chat1', SEED_CHAT)], edges: [], groups: [] } })!
    const read = await call('chat.read', { projectId: p.id, nodeId: 'shape:chat1' })
    expect(read.status).toBe('completed')
    const data = read.data as any
    expect(data).toMatchObject({ nodeId: 'shape:chat1', modelKey: 'test-model', activeConversationId: 'conv-1' })
    expect(data.conversations).toHaveLength(1)
    expect(data.conversations[0]).toMatchObject({ id: 'conv-1', title: '第一轮', messageCount: 3, active: true })
    // 目录不携带正文
    expect(JSON.stringify(read)).not.toContain('你好！有什么可以帮你')
    const messages = await call('chat.messages', { projectId: p.id, nodeId: 'shape:chat1', offset: 1, limit: 2 })
    expect(messages.data).toMatchObject({ sessionId: 'conv-1', total: 3, offset: 1 })
    const page = (messages.data as any).messages
    expect(page).toHaveLength(2)
    expect(page[0]).toMatchObject({ role: 'assistant', content: '你好！有什么可以帮你？' })
    expect(page[1]).toMatchObject({ role: 'user', intent: 'image' })
    // 非 chat 节点拒绝
    expect((await call('chat.read', { projectId: p.id, nodeId: 'shape:missing' })).error?.code).toBe('NODE_NOT_FOUND')
  })

  it('applies session operations through the shared chat-data functions', () => {
    const created = planChatPatch(SEED_CHAT, [{ action: 'chat.session.create', title: '外部会话' }])
    expect(created.ok).toBe(true)
    if (created.ok) {
      const data = JSON.parse(created.nextText)
      expect(data.conversations).toHaveLength(2)
      expect(data.activeConversationId).not.toBe('conv-1')
      expect(data.conversations.at(-1).title).toBe('外部会话')
    }
    const renamed = planChatPatch(SEED_CHAT, [{ action: 'chat.session.rename', sessionId: 'conv-1', title: '改名会话' }])
    expect(renamed.ok).toBe(true)
    if (renamed.ok) expect(JSON.parse(renamed.nextText).conversations[0].title).toBe('改名会话')
    const renamedMissing = planChatPatch(SEED_CHAT, [{ action: 'chat.session.rename', sessionId: 'ghost', title: 'x' }])
    expect(renamedMissing).toMatchObject({ ok: false, issue: { index: 0, code: 'SESSION_NOT_FOUND' } })
    const deleted = planChatPatch(SEED_CHAT, [{ action: 'chat.session.delete', sessionId: 'conv-1' }])
    expect(deleted.ok).toBe(true)
    if (deleted.ok) {
      const data = JSON.parse(deleted.nextText)
      // 删除后回落到剩余最近会话（与 GUI 一致）；这里唯一剩余会话是新建场景外的 none ——
      // seed 只有 conv-1，删除后应重建空白会话。但实现回落 remaining.at(-1)，空集才重建；
      // seed 只有一个会话，删除后即空集，因此断言空白重建。
      expect(data.conversations.length).toBeLessThanOrEqual(1)
      if (data.conversations.length === 1) expect(data.conversations[0].messages).toHaveLength(0)
      expect(data.activeConversationId).toBeTruthy()
    }
  })

  it('applies message append/edit/truncate with GUI-consistent branching semantics', () => {
    const appended = planChatPatch(SEED_CHAT, [
      { action: 'chat.message.append', message: { role: 'user', content: '外部追加的消息' } }
    ])
    expect(appended.ok).toBe(true)
    if (appended.ok) {
      const data = JSON.parse(appended.nextText)
      const active = data.conversations.find((c: any) => c.id === data.activeConversationId)
      expect(active.messages.at(-1)).toMatchObject({ role: 'user', content: '外部追加的消息' })
    }
    // 编辑 index=1（assistant）：截断其后的轮次并改写
    const edited = planChatPatch(SEED_CHAT, [{ action: 'chat.message.edit', index: 0, content: '改写的提问' }])
    expect(edited.ok).toBe(true)
    if (edited.ok) {
      const data = JSON.parse(edited.nextText)
      const active = data.conversations.find((c: any) => c.id === data.activeConversationId)
      expect(active.messages).toHaveLength(1)
      expect(active.messages[0].content).toBe('改写的提问')
    }
    const truncated = planChatPatch(SEED_CHAT, [{ action: 'chat.message.truncate', index: 1 }])
    expect(truncated.ok).toBe(true)
    if (truncated.ok) {
      const data = JSON.parse(truncated.nextText)
      const active = data.conversations.find((c: any) => c.id === data.activeConversationId)
      expect(active.messages).toHaveLength(1)
    }
    const badIndex = planChatPatch(SEED_CHAT, [{ action: 'chat.message.truncate', index: 99 }])
    expect(badIndex).toMatchObject({ ok: false, issue: { code: 'MESSAGE_INDEX_INVALID' } })
    // 生图意图保留
    const imageAppend = planChatPatch(SEED_CHAT, [
      { action: 'chat.message.append', message: { role: 'user', content: '生成海报', intent: 'image' } }
    ])
    expect(imageAppend.ok).toBe(true)
    if (imageAppend.ok) {
      const data = JSON.parse(imageAppend.nextText)
      const active = data.conversations.find((c: any) => c.id === data.activeConversationId)
      expect(active.messages.at(-1).intent).toBe('image')
    }
  })

  it('carries attachment media resolutions only as ids in external input', async () => {
    const p = createProject('附件')
    const source = join(getDataDir(), 'agent-exports', 'att.png')
    writeFileSync(source, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7]))
    const imported = await call('media.import', { projectId: p.id, filePath: source }, key())
    const mediaId = (imported.data as any).mediaId
    saveProject({ id: p.id, graph: { nodes: [chatNode('chat1', SEED_CHAT)], edges: [], groups: [] } })!
    active = p.id
    let captured: any = null
    service = new LocalAccessService({
      instanceId: randomUUID(),
      appVersion: 'test',
      exportDirectory: join(getDataDir(), 'agent-exports'),
      activeProjectId: () => active,
      desktop: {
        run: async (request, commit) => {
          captured = request
          const before = openProject(p.id)!
          commit?.(before.meta.graphVersion)
          return { graphVersion: before.meta.graphVersion }
        }
      }
    })
    const patched = await call(
      'graph.patch',
      {
        projectId: p.id,
        expectedGraphVersion: 1,
        ops: [
          {
            action: 'chat.patch',
            nodeId: 'shape:chat1',
            ops: [
              { action: 'chat.message.append', message: { role: 'user', content: '看这张图', images: [{ mediaId }] } }
            ]
          }
        ]
      },
      key()
    )
    expect(patched.status).toBe('completed')
    // 外部输入只有 mediaId；存储事实由 main 解析并注入
    const sentOps = (captured.ops ?? []).filter((op: any) => op.action === 'chat.patch')
    expect(JSON.stringify(sentOps[0])).toContain(mediaId)
    expect(JSON.stringify(sentOps[0])).not.toContain('projects/')
    expect(captured.mediaResolutions[mediaId]).toMatchObject({ mediaId, mediaMime: 'image/png' })
    // 未登记的附件 mediaId 拒绝
    const ghost = await call(
      'graph.patch',
      {
        projectId: p.id,
        expectedGraphVersion: 1,
        ops: [
          {
            action: 'chat.patch',
            nodeId: 'shape:chat1',
            ops: [{ action: 'chat.message.append', message: { role: 'user', content: 'x', images: [{ mediaId: 'ghost' }] } }]
          }
        ]
      },
      key()
    )
    expect(ghost.error?.code).toBe('MEDIA_NOT_FOUND')
  })
})

describe('F6 output.get coverage: website/code', () => {
  it('projects website links from config via the shared validator', async () => {
    const p = createProject('网址')
    const websiteNode: CanvasNode = {
      ...chatNode('w', ''),
      id: 'shape:w',
      type: 'website',
      contractVersion: 1,
      params: { config: JSON.stringify({ name: '示例站点', url: 'https://example.com/page' }) },
      content: { kind: 'empty' }
    }
    saveProject({ id: p.id, graph: { nodes: [websiteNode], edges: [], groups: [] } })!
    const output = await call('output.get', { projectId: p.id, nodeId: 'shape:w' })
    expect(output.status).toBe('completed')
    expect(output.data).toMatchObject({ nodeType: 'website', outputSource: 'document' })
    expect((output.data as any).outputs[0]).toMatchObject({
      portId: 'out-website',
      kind: 'json',
      json: { name: '示例站点', url: 'https://example.com/page' }
    })
  })

  it('projects code node named-field outputs from the stored run result', async () => {
    const p = createProject('代码')
    const config = JSON.stringify({
      source: 'return { greeting: input }',
      inputName: 'input',
      inputType: 'string',
      outputName: 'result',
      outputType: 'string',
      params: [],
      outputs: [{ name: 'greeting', type: 'string' }],
      outputMode: 'fields'
    })
    const codeNode: CanvasNode = {
      ...chatNode('c', ''),
      id: 'shape:c',
      type: 'code',
      contractVersion: 3,
      params: { config },
      content: { kind: 'empty' }
    }
    saveProject({
      id: p.id,
      graph: { nodes: [codeNode], edges: [], groups: [] },
      tldrawSnapshot: {
        store: {
          'shape:c': {
            type: 'node-card',
            props: { nodeType: 'code', config },
            meta: {
              nodeResult: JSON.stringify({
                kind: 'code-outputs',
                values: { 'out-greeting': { kind: 'text', text: '你好，世界' } }
              })
            }
          }
        }
      }
    })!
    const output = await call('output.get', { projectId: p.id, nodeId: 'shape:c' })
    expect(output.status).toBe('completed')
    expect(output.data).toMatchObject({ nodeType: 'code', outputSource: 'run' })
    expect((output.data as any).outputs).toEqual([
      { portId: 'out-greeting', kind: 'text', text: '你好，世界' }
    ])
  })

  it('projects structured data through schema validation after its shared migration', async () => {
    const p = createProject('结构数据')
    const config = JSON.stringify({ schema: { id: 'json.any', version: 1 } })
    const structuredNode: CanvasNode = {
      ...chatNode('s', '{"level": 3}'),
      id: 'shape:s',
      type: 'structured',
      contractVersion: 1,
      params: { config }
    }
    saveProject({ id: p.id, graph: { nodes: [structuredNode], edges: [], groups: [] } })!
    const output = await call('output.get', { projectId: p.id, nodeId: 'shape:s' })
    expect(output.status).toBe('completed')
    expect(output.data).toMatchObject({ nodeType: 'structured', outputSource: 'run' })
    expect((output.data as any).outputs).toEqual([
      { portId: 'out-json', kind: 'json', json: { level: 3 } }
    ])
  })
})

describe('chat.patch after removing fixed output', () => {
  it('rejects removed actions and omits old delivery fields from reads', async () => {
    expect(ChatPatchOpsSchema.safeParse([{ action: 'chat.delivery.pin' }]).success).toBe(false)
    expect(ChatPatchOpsSchema.safeParse([{ action: 'chat.delivery.release', versionId: randomUUID() }]).success).toBe(false)
    const p = createProject('旧对话')
    const nodeId = 'shape:chat1'
    const raw = JSON.parse(SEED_CHAT)
    raw.delivery = { sessionId: 'conv-1', versionId: randomUUID(), content: '旧固定值' }
    raw.conversations[0].messages[1].deliveryVersion = raw.delivery.versionId
    const text = JSON.stringify(raw)
    saveProject({ id: p.id, graph: { nodes: [chatNode('chat1', text)], edges: [], groups: [] } })!
    const read = await call('chat.read', { projectId: p.id, nodeId })
    expect(read.status).toBe('completed')
    expect(read.data).not.toHaveProperty('delivery')
    const body = await call('chat.messages', { projectId: p.id, nodeId, sessionId: 'conv-1', offset: 1, limit: 1 })
    expect(body.data).toMatchObject({ messages: [{ content: '你好！有什么可以帮你？' }] })
    expect(JSON.stringify(body.data)).not.toMatch(/"delivery"|"deliveryVersion"/)
    const next = planChatPatch(text, [{action:'chat.session.delete', sessionId:'conv-1'}])
    expect(next.ok).toBe(true)
  })
})

describe('O06 typed chat.patch / read parity', () => {
  const target = {action:'chat.output.freeze' as const,sessionId:'conv-1',index:1,expectedUpdatedAt:2,expectedVersion:null}
  it('freezes via the service, returns metadata separately from message bodies and rejects stale or forged replacements', async () => {
    expect(ChatPatchOpsSchema.safeParse([{...target,content:'替代回复'}]).success).toBe(false)
    expect(planChatPatch(SEED_CHAT,[{action:'chat.message.edit',index:1,content:'伪造'}])).toMatchObject({ok:false,issue:{code:'MESSAGE_INDEX_INVALID'}})
    const p=createProject('O06 测试'), nodeId='shape:chat1'
    let text=JSON.stringify({...JSON.parse(SEED_CHAT),modelKey:'chosen-in-text'})
    const save=()=>saveProject({id:p.id,graph:{nodes:[chatNode('chat1',text)],edges:[],groups:[]}})
    save();active=p.id
    service=new LocalAccessService({instanceId:randomUUID(),appVersion:'test',exportDirectory:join(getDataDir(),'agent-exports'),activeProjectId:()=>active,
      desktop:{ask:async()=>{throw new Error('UNEXPECTED_APPROVAL')},run:async(request,commit)=>{
        const op=request.ops?.[0];if(!op||op.action!=='chat.patch')throw new Error('Expected chat.patch')
        const planned=planChatPatch(text,op.ops);if(!planned.ok)throw new Error(planned.issue.code)
        commit?.(openProject(p.id)!.meta.graphVersion)
        text=planned.nextText;save();return {graphVersion:openProject(p.id)!.meta.graphVersion}
      }}})
    const patch=async (ops:unknown[])=>call('graph.patch',{projectId:p.id,expectedGraphVersion:openProject(p.id)!.meta.graphVersion,
      ops:[{action:'chat.patch',nodeId,ops}]},key())
    expect((await patch([target])).status).toBe('completed')
    const versionId=JSON.parse(text).conversations[0].outputPolicy.versionId
    const read=await call('chat.read',{projectId:p.id,nodeId})
    expect(read.data).toMatchObject({modelKey:'chosen-in-text',conversations:[{outputPolicy:{sessionId:'conv-1',mode:'frozen',versionId,index:1}}]})
    expect(JSON.stringify(read.data)).not.toContain('你好！有什么可以帮你')
    const body=await call('chat.messages',{projectId:p.id,nodeId,sessionId:'conv-1',offset:1,limit:1})
    expect(body.data).toMatchObject({outputPolicy:{content:'你好！有什么可以帮你？',versionId,index:1},messages:[{content:'你好！有什么可以帮你？'}]})
    expect(planChatPatch(text,[target])).toMatchObject({ok:false,issue:{code:'CHAT_OUTPUT_STALE_OR_UNAVAILABLE'}})
    expect(planChatPatch(text,[{action:'chat.session.delete',sessionId:'conv-1'}])).toMatchObject({ok:false,issue:{code:'CHAT_OUTPUT_IN_USE'}})
    expect((await patch([{action:'chat.output.auto',sessionId:'conv-1',expectedVersion:versionId}])).status).toBe('completed')
    expect(JSON.parse(text).conversations[0].outputPolicy).toMatchObject({mode:'auto'})
    expect((await call('chat.messages',{projectId:p.id,nodeId,sessionId:'ghost',offset:0,limit:1})).error?.code).toBe('NOT_FOUND')
  })
  it('does not copy documents, summary or frozen output into a second session',async()=>{
    const raw=JSON.parse(SEED_CHAT);raw.conversations[0].documents=[{name:'private',content:'doc-a'}];raw.conversations[0].summary='summary-a'
    const next=planChatPatch(JSON.stringify(raw),[target,{action:'chat.session.create'}]);if(!next.ok)throw new Error(next.issue.code)
    const saved=JSON.parse(next.nextText), original=saved.conversations[0]
    expect(saved).toMatchObject({documents:[],summary:'',messages:[]})
    const p=createProject('O06 切换会话');saveProject({id:p.id,graph:{nodes:[chatNode('chat1',next.nextText)],edges:[],groups:[]}})
    const body=await call('chat.messages',{projectId:p.id,nodeId:'shape:chat1',offset:0,limit:1})
    expect(body.data).toMatchObject({messages:[]});expect(body.data).not.toHaveProperty('outputPolicy')
    const thaw={action:'chat.output.auto' as const,sessionId:original.id,expectedVersion:original.outputPolicy.versionId}
    expect(planChatPatch(next.nextText,[thaw]).ok).toBe(false)
    const removed=planChatPatch(next.nextText,[{action:'chat.session.select',sessionId:original.id},thaw,{action:'chat.session.delete',sessionId:original.id}])
    expect(removed.ok && JSON.parse(removed.nextText)).toMatchObject({documents:[],summary:'',messages:[]})
  })
})

it('O06 actual CLI + MCP stdio share the local server and persisted output selection', async () => {
  const p=createProject('O06 local transport'), nodeId='shape:chat1';active=p.id
  let text=SEED_CHAT
  const save=()=>saveProject({id:p.id,graph:{nodes:[chatNode('chat1',text)],edges:[],groups:[]}})
  save()
  const base=resolve('qa/verification');mkdirSync(base,{recursive:true})
  const bin=mkdtempSync(join(base,'cli-')), env={...process.env,ELECTRON_RUN_AS_NODE:'1'}
  const client=new Client({name:'o06-acceptance',version:'1'},{capabilities:{}})
  if(resolve(bin,'..')!==base || !/^cli-[a-zA-Z0-9]{6}$/.test(basename(bin)))throw new Error('ISOLATION_BOUNDARY')
  let server: LocalAccessServer | undefined
  try {
    server=await startLocalAccessServer({dataDirectory:directory,appVersion:'test',activeProjectId:()=>active,
    desktop:{ask:async()=>{throw new Error('UNEXPECTED_APPROVAL')},run:async(request,commit)=>{
      const op=request.ops?.[0];if(op?.action!=='chat.patch')throw new Error('EXPECTED_CHAT_PATCH')
      const planned=planChatPatch(text,op.ops);if(!planned.ok)throw new Error(planned.issue.code)
      commit?.(openProject(p.id)!.meta.graphVersion);text=planned.nextText;save()
      return {graphVersion:openProject(p.id)!.meta.graphVersion}
    }}}).catch(error=>rethrowNativeListenFailure(error,directory))
    expect(spawnSync(process.execPath,['scripts/build-test-cli.mjs',basename(bin)],{env,timeout:60000}).status).toBe(0)
    const cliPath=join(bin,'local-agent.js'), file=join(directory,'input.json')
    const cli=async(args:string[],input:unknown,write=false)=>{
      writeFileSync(file,JSON.stringify({input,...(write?{idempotencyKey:key()}:{})}))
      const {stdout}=await promisify(execFile)(process.execPath,[cliPath,...args,'--data-dir',directory,'--input-file',file],{env,timeout:25000})
      return JSON.parse(stdout)
    }
    await client.connect(new StdioClientTransport({command:process.execPath,args:[cliPath,'mcp','serve','--profile','full','--data-dir',directory],
      env:Object.fromEntries(Object.entries(env).filter((e):e is [string,string]=>e[1]!==undefined)),stderr:'pipe'}))
    const graph=(ops:unknown[])=>({projectId:p.id,expectedGraphVersion:openProject(p.id)!.meta.graphVersion,ops:[{action:'chat.patch',nodeId,ops}]})
    const frozen=await cli(['graph','patch'],graph([{action:'chat.output.freeze',sessionId:'conv-1',index:1,expectedUpdatedAt:2,expectedVersion:null}]),true)
    expect(frozen.status).toBe('completed')
    const directoryRead=await cli(['chat','read'],{projectId:p.id,nodeId})
    const versionId=directoryRead.data.conversations[0].outputPolicy.versionId
    expect(JSON.stringify(directoryRead)).not.toContain('你好！有什么可以帮你')
    const msg=await client.callTool({name:'chat_messages',arguments:{input:{projectId:p.id,nodeId,sessionId:'conv-1',offset:0,limit:10}}})
    expect(msg.structuredContent).toMatchObject({data:{outputPolicy:{mode:'frozen',content:'你好！有什么可以帮你？',versionId}}})
    const restore=await client.callTool({name:'graph_patch',arguments:{input:graph([{action:'chat.output.auto',sessionId:'conv-1',expectedVersion:versionId}]),idempotencyKey:key()}})
    expect(restore.structuredContent).toMatchObject({status:'completed'})
    const after=await cli(['chat','messages'],{projectId:p.id,nodeId,sessionId:'conv-1',offset:0,limit:10})
    expect(after.data.outputPolicy.mode).toBe('auto')
    expect(after.data.outputPolicy).not.toHaveProperty('content')
    expect(after.data.outputPolicy.versionId).not.toBe(versionId)
  } finally {
    await client.close();server?.close()
    rmSync(bin,{recursive:true,force:true})
  }
},100_000)

it('generic direct and proposed graph edits keep persisted chat history and output authority', async()=>{
  const p=createProject('O06 隔离编辑');active=p.id
  const nodeId='shape:chat1', plan=planChatPatch(SEED_CHAT,[{action:'chat.output.freeze',sessionId:'conv-1',index:1,expectedUpdatedAt:2,expectedVersion:null}])
  if(!plan.ok)throw new Error(plan.issue.code)
  saveProject({id:p.id,graph:{nodes:[chatNode('chat1',plan.nextText)],edges:[],groups:[]}})
  let desktopCalls=0
  service=new LocalAccessService({instanceId:randomUUID(),appVersion:'test',exportDirectory:join(getDataDir(),'agent-exports'),activeProjectId:()=>active,
    desktop:{ask:async()=>{throw new Error('UNEXPECTED_APPROVAL')},run:async()=>{desktopCalls++;throw new Error('UNEXPECTED_HOST_CALL')}}})
  const graphVersion=openProject(p.id)!.meta.graphVersion
  for(const operation of ['graph.patch','graph.patch.propose']){
    const result=await call(operation,{projectId:p.id,expectedGraphVersion:graphVersion,ops:[{action:'node.update',nodeId,text:''}]},key())
    expect(result.error?.code).toBe('INVALID_INPUT')
    expect(openProject(p.id)!.meta.graphVersion).toBe(graphVersion)
    expect(openProject(p.id)!.nodes[0]?.content.text).toBe(plan.nextText)
  }
  expect(desktopCalls).toBe(0)
})
