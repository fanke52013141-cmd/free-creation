import { publishedTextFlow } from './fixtures/published-text-flow'
import { ACTIVE_NODE_TYPE_IDS } from '../src/shared/types'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  mkdtempSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import { rethrowNativeListenFailure } from './helpers/native-ipc-diagnostic'
import { checkAclProbe, checkWindowsDescriptor } from './helpers/windows-descriptor-acl'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import AdmZip from 'adm-zip'
vi.mock('electron', () => ({ app: undefined }))
import { closeDb, getDb, getDataDir } from '../src/main/store/db'
import { createProject, hasSavedProjectSnapshot, markProjectOperated, openProject, saveProject } from '../src/main/store/projects.repo'
import { publishSkillCatalogAccess } from '../src/main/agent-access/skill-catalog-ops'
import { SkillCatalogStore } from '../src/main/skill-catalog'
import { PiCapabilityService } from '../src/main/pi-capabilities/service'
import { isOfficialFlowId } from '../src/shared/official-flows'
import { listWorkflowTemplates, saveWorkflowTemplate } from '../src/main/store/workspace-state.repo'
import { LocalAccessService } from '../src/main/agent-access/service'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import {
  ACCESS_KEY_TTL_MS,
  ACCESS_OPERATIONS,
  AccessResponseSchema,
  nodeAccessDirectory,
  operationDirectory,
  toolInputSchema,
  validateAccessRegistry
} from '../src/shared/agent-access/registry'
import { createFakeHost } from './helpers/node-library-host'
import { startLocalAccessServer, type LocalAccessServer } from '../src/main/agent-access/server'
import { callLocalOperation } from '../src/local-agent/client'
import { DesktopAccessError, type AccessDesktop } from '../src/main/agent-access/desktop'
import { SqliteModelHost } from '../src/main/model-host/sqlite-model-host'
import { createResource, archiveResource, searchResources } from '../src/main/store/library.repo'

let directory: string
let service: LocalAccessService
let active: string | null
let server: LocalAccessServer | undefined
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
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'canvas-local-access-test-'))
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
  server?.close()
  server = undefined
  publishSkillCatalogAccess(undefined)
  closeDb()
  setGatewayEventSink(null)
  process.env.CANVAS_DATA_DIR = originalDirectory
  if (originalDirectory === undefined) delete process.env.CANVAS_DATA_DIR
  if (
    resolve(directory, '..') !== resolve(tmpdir()) ||
    !basename(directory).startsWith('canvas-local-access-test-')
  )
    throw new Error('ACCESS_TEST_CLEANUP_OUTSIDE_ISOLATION')
  rmSync(directory, { recursive: true, force: true })
})

// Never read out/main here: it can be absent in a clean checkout or belong to
// another revision. Build the real CLI in an isolated folder with its production config.
let testCliDir: string | undefined
function diagnostic(stderr: string): string {
  // Child output can contain local paths, inputs and discovery details. Report
  // only bounded, allowlisted failure classes, never the data or account name.
  return /\b(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ENOENT|EACCES|EPERM|ETIMEDOUT|ERR_DLOPEN_FAILED)\b/.exec(stderr)?.[0]
    ?? (stderr.length ? 'REDACTED_STDERR' : 'NO_STDERR')
}
function currentCli(): string {
  if (!testCliDir) {
    const root = resolve('qa/verification')
    mkdirSync(root, { recursive: true })
    const dir = mkdtempSync(join(root, 'cli-'))
    const result = spawnSync(process.execPath, ['scripts/build-test-cli.mjs', basename(dir)], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8', windowsHide: true, timeout: 60000
    })
    if (result.status !== 0 || !existsSync(join(dir, 'local-agent.js'))) {
      rmSync(dir, { recursive: true, force: true })
      throw new Error('CLI_BUILD_FAILED:' + diagnostic(result.stderr ?? ''))
    }
    testCliDir = dir
  }
  return join(testCliDir, 'local-agent.js')
}
afterAll(() => {
  if (testCliDir) rmSync(testCliDir, { recursive: true, force: true })
})

describe('local Agent vertical slice', () => {
  it('builds a fresh CLI matching the live operation and node contracts without a running application', () => {
    const result = spawnSync(process.execPath, [currentCli(), 'contracts'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024
    })
    expect(result.status, 'CLI_CONTRACTS:' + diagnostic(result.stderr ?? '')).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(JSON.parse(JSON.stringify({
      apiVersion: 1, operations: operationDirectory(), nodes: nodeAccessDirectory()
    })))
  }, 100000)

  it('CLI 和 MCP 使用同一节点流写入契约，拒绝缺少来源的请求', async () => {
    const cliPath = currentCli()
    const file = join(directory, 'invalid-flow-input.json')
    const args = { input: {}, idempotencyKey: key() }
    writeFileSync(file, JSON.stringify(args))
    const client = new Client({ name: 'flow-list', version: '1' }, { capabilities: {} })
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliPath, 'mcp', 'serve', '--profile', 'full', '--data-dir', directory],
      env: { ELECTRON_RUN_AS_NODE: '1' }, stderr: 'pipe'
    })
    try {
      await client.connect(transport)
      const { tools } = await client.listTools()
      for (const operation of ['node.library.duplicate', 'composite.expand']) {
        const name = operation.replaceAll('.', '_')
        expect(tools.find(tool => tool.name === name)?.annotations?.readOnlyHint).toBe(false)
        const cli = spawnSync(process.execPath, [
          cliPath, ...operation.split('.'), '--input-file', file, '--data-dir', directory
        ], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', windowsHide: true, timeout: 30000 })
        expect(cli.status).toBe(2)
        expect(JSON.parse(cli.stdout)).toMatchObject({ error: { code: 'INVALID_INPUT' } })
        const result = await client.callTool({ name, arguments: args })
        expect(result.structuredContent).toMatchObject({ error: { code: 'INVALID_INPUT' } })
      }
    } finally {
      await client.close()
    }
  }, 100000)

  it('exposes the read-only skill catalog at real CLI and MCP versioned boundaries', async () => {
    const cliPath = currentCli()
    const privateGrant = 'UNTRUSTED_CATALOG_AUTHORITY'
    const input = { projectId: 'project-1', grant: privateGrant }
    const file = join(directory, 'skill-catalog-invalid.json')
    writeFileSync(file, JSON.stringify({ input }))
    const cli = spawnSync(
      process.execPath,
      [cliPath, 'skill', 'catalog', '--input-file', file, '--data-dir', directory],
      {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30000
      }
    )
    expect(cli.status).toBe(2)
    expect(JSON.parse(cli.stdout)).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    expect(cli.stdout).not.toContain(privateGrant)
    const client = new Client({ name: 'skill-catalog-acceptance', version: '1' }, { capabilities: {} })
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliPath, 'mcp', 'serve', '--profile', 'full', '--data-dir', directory],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      stderr: 'pipe'
    })
    try {
      await client.connect(transport)
      const { tools } = await client.listTools()
      const tool = tools.find((item) => item.name === 'skill_catalog')
      expect(tool?.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      })
      const rejected = await client.callTool({
        name: 'skill_catalog',
        arguments: { input }
      })
      expect(rejected.isError).toBe(true)
      expect(rejected.structuredContent).toMatchObject({ error: { code: 'INVALID_INPUT' } })
      expect(JSON.stringify(rejected)).not.toContain(privateGrant)
      const offline = await client.callTool({
        name: 'skill_catalog',
        arguments: { input: { projectId: 'project-1' } }
      })
      expect(offline.isError).toBe(true)
      expect(offline.structuredContent).toMatchObject({ error: { code: 'APP_NOT_RUNNING' } })
    } finally {
      await client.close()
      await transport.close()
    }
  }, 100000)

  it('validates Pi capability operations at the real CLI and MCP boundaries before any desktop access', async () => {
    const cliPath = currentCli()
    const attempt = {
      input: {
        projectId: 'project-1',
        request: {
          projectId: 'project-1', nodeId: 'shape:chat', kind: 'chat',
          action: 'add-server', name: 'fixture', url: 'https://example.invalid/mcp',
          token: 'PRIVATE_TOKEN_SHOULD_NOT_BE_ACCEPTED', approved: true
        }
      },
      idempotencyKey: key()
    }
    const file = join(directory, 'pi-input.json')
    writeFileSync(file, JSON.stringify(attempt))
    const cli = spawnSync(process.execPath,
      [cliPath, 'pi', 'capability', 'configure', '--input-file', file, '--data-dir', directory],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', windowsHide: true, timeout: 30000 }
    )
    expect(cli.status).toBe(2)
    expect(JSON.parse(cli.stdout)).toMatchObject({ error: { code: 'INVALID_INPUT', phase: 'validate' } })
    expect(cli.stdout).not.toContain(attempt.input.request.token)
    const client = new Client({ name: 'pi-acceptance', version: '1' }, { capabilities: {} })
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliPath, 'mcp', 'serve', '--profile', 'full', '--data-dir', directory],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      stderr: 'pipe'
    })
    try {
      await client.connect(transport)
      const { tools } = await client.listTools()
      expect(tools.find((item) => item.name === 'pi_capability_list')?.annotations?.readOnlyHint).toBe(true)
      expect(tools.find((item) => item.name === 'pi_capability_configure')?.annotations).toMatchObject({
        readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true
      })
      const blocked = await client.callTool({ name: 'pi_capability_configure', arguments: attempt })
      expect(blocked.isError).toBe(true)
      expect(blocked.structuredContent).toMatchObject({ error: { code: 'INVALID_INPUT', phase: 'validate' } })
      expect(JSON.stringify(blocked)).not.toContain(attempt.input.request.token)
    } finally {
      await client.close()
      await transport.close()
    }
  }, 100000)

  it('exposes named skill installation, source-aware catalog and node-library queries over actual CLI and MCP transports', async () => {
    const cliPath = currentCli()
    const target = createProject('三入口技能目录')
    active = target.id
    const catalog = new SkillCatalogStore(
      getDb(),
      (id) => active === id && hasSavedProjectSnapshot(id)
    )
    publishSkillCatalogAccess((id, page) => catalog.list(id, page))
    const pi = new PiCapabilityService(getDb(), {
      isActive: () => true,
      confirm: async () => true
    })
    await pi.dispatch({
      projectId: target.id,
      nodeId: 'shape:test',
      kind: 'chat',
      action: 'install-skill',
      entries: [{
        path: 'SKILL.md',
        content: '---\nname: Pi-project-skill\nversion: 1\n---\nPRIVATE_PI_CATALOG_BODY'
      }]
    })
    const blueprintDesktop = createFakeHost()
    server = await startLocalAccessServer({
      desktop: blueprintDesktop.host,
      dataDirectory: directory,
      appVersion: 'test',
      activeProjectId: () => active
    }).catch((error) => rethrowNativeListenFailure(error, directory))
    const sourcePath = join(directory, 'SKILL.md')
    writeFileSync(
      sourcePath,
      '---\nname: transport-fixture\nversion: v1\n---\nprivate-transport-instructions'
    )
    const inputFile = join(directory, 'install.json')
    writeFileSync(
      inputFile,
      JSON.stringify({ input: { sourcePath, name: 'CLI命名技能' }, idempotencyKey: key() })
    )
    const runCli = (command: string[], file: string) => new Promise<{
      code: number | null
      detail: string
      output: string
    }>((resolveCall, reject) => {
        const child = spawn(
          process.execPath,
          [
            cliPath,
            ...command,
            '--data-dir',
            directory,
            '--input-file',
            file
          ],
          {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe']
          }
        )
        let output = ''
        child.stdout.on('data', (chunk) => {
          output += chunk
        })
        let stderr = ''
        child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4096) })
        child.once('error', (error) => reject(new Error('CLI_SPAWN:' + diagnostic(error.message))))
        child.once('close', (code) => resolveCall({ code, output, detail: diagnostic(stderr) }))
      })
    const cli = await runCli(['skill', 'install'], inputFile)
    expect(cli.code, 'CLI_SKILL_INSTALL:' + cli.detail).toBe(0)
    expect(JSON.parse(cli.output).data).toMatchObject({ name: 'CLI命名技能', version: 'v1' })
    const catalogInput = join(directory, 'skill-catalog.json')
    writeFileSync(catalogInput, JSON.stringify({ input: { projectId: target.id } }))
    const catalogCli = await runCli(['skill', 'catalog'], catalogInput)
    expect(catalogCli.code, 'CLI_SKILL_CATALOG:' + catalogCli.detail).toBe(0)
    const cliCatalog = JSON.parse(catalogCli.output).data
    expect(cliCatalog).toMatchObject({
      total: 2,
      errors: [],
      skills: [
        { pin: { source: 'flow' }, name: 'CLI命名技能', availability: 'ready' },
        { pin: { source: 'pi' }, name: 'Pi-project-skill', availability: 'disabled' }
      ]
    })
    expect(cliCatalog).toEqual(catalog.list(target.id))
    expect(catalogCli.output).not.toMatch(/private-transport-instructions|PRIVATE_PI_CATALOG_BODY/)
    const client = new Client({ name: 'skill-acceptance', version: '1' }, { capabilities: {} })
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliPath, 'mcp', 'serve', '--profile', 'full', '--data-dir', directory],
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined
          )
        ),
        ELECTRON_RUN_AS_NODE: '1'
      },
      stderr: 'pipe'
    })
    try {
      await client.connect(transport)
      const tools = await client.listTools()
      const tool = (name: string) => tools.tools.find((entry) => entry.name === name)
      expect(tool('project_create')?.annotations).toMatchObject({
        readOnlyHint: false, destructiveHint: false, idempotentHint: false
      })
      expect(tool('project_delete')?.annotations).toMatchObject({
        readOnlyHint: false, destructiveHint: true, idempotentHint: false
      })
      expect(tool('node_execute')?.description).toContain('可能产生费用')
      for (const name of [
        'skill_install',
        'skill_list',
        'chat_skill_bind',
        'chat_skill_list',
        'node_library_save',
        'node_library_list'
      ])
        expect(tools.tools.some((tool) => tool.name === name)).toBe(true)
      const list = await client.callTool({ name: 'skill_list', arguments: { input: {} } })
      expect(list.isError).toBe(false)
      expect(JSON.stringify(list)).toContain('CLI命名技能')
      expect(JSON.stringify(list)).not.toContain('private-transport-instructions')
      const mcpCatalog = await client.callTool({
        name: 'skill_catalog',
        arguments: { input: { projectId: target.id } }
      })
      expect(mcpCatalog.isError).toBe(false)
      expect(mcpCatalog.structuredContent).toMatchObject({ data: cliCatalog })
      const denied = await client.callTool({
        name: 'skill_catalog',
        arguments: { input: { projectId: 'different-project' } }
      })
      expect(denied.isError).toBe(true)
      expect(denied.structuredContent).toMatchObject({
        error: { code: 'SKILL_CATALOG_PROJECT_INACTIVE' }
      })
      const templates = await client.callTool({
        name: 'node_library_list',
        arguments: { input: { source: 'personal' } }
      })
      expect(templates.isError).toBe(false)
      expect((templates.structuredContent as any).data.total).toBe(0)
      const query = 'QA template body only'
      const entry = saveWorkflowTemplate({
        name: 'Transport template',
        nodes: [{ title: 'Text', nodeType: 'text', text: query }],
        edges: [],
        nodeCount: 1
      })
      const searchFile = join(directory, 'template-search.json')
      const searchInput = { input: { query } }
      writeFileSync(searchFile, JSON.stringify(searchInput))
      const cliSearch = await runCli(['node', 'library', 'search'], searchFile)
      const mcpSearch = await client.callTool({
        name: 'node_library_search',
        arguments: searchInput
      })
      expect(cliSearch.code, 'CLI_LIBRARY_SEARCH:' + cliSearch.detail).toBe(0)
      expect(mcpSearch.isError).toBe(false)
      const cliData = JSON.parse(cliSearch.output).data
      expect(cliData).toMatchObject({ total: 1, items: [{ id: entry.id }] })
      expect(mcpSearch.structuredContent).toMatchObject({ data: cliData })
      expect(JSON.stringify(cliData)).not.toContain(query)
      // Real CLI/stdIO MCP use the same application socket: stable catalog revision,
      // topology-only details and one saved insertion shared by CLI and MCP replay.
      const officialQuery = { input: {source:'official', offset:0, limit:2} }
      writeFileSync(searchFile, JSON.stringify(officialQuery))
      const officialCli = await runCli(['node','library','search'], searchFile)
      expect(officialCli.code).toBe(0)
      const official = JSON.parse(officialCli.output).data
      const officialMcp = await client.callTool({name:'node_library_search',arguments:officialQuery})
      expect(officialMcp.isError).toBe(false)
      expect(officialMcp.structuredContent).toMatchObject({data:official})
      expect(official).toMatchObject({total:11, items:[{source:'official',templateVersion:1},{source:'official',templateVersion:1}]})
      const entryId = official.items[0].id
      const getInput = { input: {entryId} }
      writeFileSync(searchFile, JSON.stringify(getInput))
      const infoCli = await runCli(['node','library','get'], searchFile)
      expect(infoCli.code).toBe(0)
      const info = JSON.parse(infoCli.output).data
      const infoMcp = await client.callTool({name:'node_library_get', arguments:getInput})
      expect(infoMcp.isError).toBe(false)
      expect(infoMcp.structuredContent).toMatchObject({data:info})
      expect(info).toMatchObject({entryId, source:'official', templateVersion:1})
      const insertInput = {input:{entryId,projectId:target.id,expectedGraphVersion:openProject(target.id)!.meta.graphVersion,x:42,y:50},idempotencyKey:key()}
      writeFileSync(searchFile, JSON.stringify(insertInput))
      const insertCli = await runCli(['node','library','insert'], searchFile)
      expect(insertCli.code,'CLI_OFFICIAL_INSERT:'+insertCli.detail).toBe(0)
      const copied=JSON.parse(insertCli.output).data
      expect(copied).toMatchObject({entryId,saved:true,skippedEdges:0,media:[]})
      const replay = await client.callTool({name:'node_library_insert',arguments:insertInput})
      expect(replay.isError).toBe(false)
      expect(replay.structuredContent).toMatchObject({data:copied})
      expect(openProject(target.id)?.nodes).toHaveLength(info.nodeCount)
      expect(blueprintDesktop.calls.map(c=>c.action)).toEqual(['graph-patch'])

      const { publishCompositeVersion } = await import('../src/main/store/composite.repo')
      const { record } = await publishCompositeVersion(publishedTextFlow())
      for (const [operation, input] of [
        ['node.library.duplicate', { entryId }],
        ['composite.expand', {
          projectId: target.id, capabilityId: record.capabilityId,
          version: record.version, expectedGraphVersion: openProject(target.id)!.meta.graphVersion
        }]
      ] as const) {
        const request = { input, idempotencyKey: key() }
        writeFileSync(searchFile, JSON.stringify(request))
        const result = await runCli(operation.split('.'), searchFile)
        expect(result.code, result.output).toBe(0)
        const receipt = JSON.parse(result.output).data
        const same = await client.callTool({ name: operation.replaceAll('.', '_'), arguments: request })
        expect(same.isError).toBe(false)
        expect(same.structuredContent).toMatchObject({ data: receipt })
      }
      expect(openProject(target.id)?.nodes).toHaveLength(info.nodeCount + 1)
      expect(blueprintDesktop.calls.map(c => c.action)).toEqual(['graph-patch', 'graph-patch'])
      expect(listWorkflowTemplates().filter(item => !isOfficialFlowId(item.id) && item.name === info.name + '副本')).toHaveLength(1)
    } finally {
      await client.close()
      await transport.close()
    }
  }, 60000)

  it('installs independently named skills, preserves immutable versions, and excludes private content from summaries and diagnostics', async () => {
    const sourcePath = join(directory, 'SKILL.md')
    writeFileSync(sourcePath, '---\nname: original\nversion: v1\n---\nprivate-skill-instructions')
    const installKey = key()
    const installed = await call('skill.install', { sourcePath, name: '我的角色技能' }, installKey)
    expect(installed.status).toBe('completed')
    expect(installed.data).toMatchObject({ name: '我的角色技能', version: 'v1' })
    expect(
      (await call('skill.install', { sourcePath, name: '我的角色技能' }, installKey)).data
    ).toEqual(installed.data)
    expect(
      (await call('skill.install', { sourcePath, name: '另一个名称' }, key())).error?.code
    ).toBe('SKILL_VERSION_IMMUTABLE')
    const list = await call('skill.list')
    expect(JSON.stringify(list)).not.toContain('private-skill-instructions')
    expect(JSON.stringify(events)).not.toContain('private-skill-instructions')
    expect(JSON.stringify(events)).not.toContain(sourcePath)
    const bad = join(directory, 'bad.md')
    writeFileSync(bad, 'x'.repeat(131073))
    expect((await call('skill.install', { sourcePath: bad, name: 'bad' }, key())).error?.code).toBe(
      'SKILL_PACKAGE_INVALID'
    )
  })

  it('binds installed skills through the desktop and saves an independently named clean reusable chat node', async () => {
    const sourcePath = join(directory, 'SKILL.md')
    writeFileSync(sourcePath, '---\nname: fixture\nversion: v1\n---\nprivate-instructions')
    const install = await call('skill.install', { sourcePath, name: '角色技能' }, key())
    const skill = install.data as { id: string; version: string }
    const p = createProject('skill project')
    const nodeId = 'shape:chat1'
    const graph = {
      nodes: [
        {
          id: nodeId,
          type: 'chat',
          title: 'AI 对话',
          w: 480,
          h: 320,
          params: { config: '{}' },
          content: { kind: 'text', text: 'private-chat-history-and-attachment' }
        }
      ],
      edges: [],
      groups: []
    }
    saveProject({ id: p.id, expectedGraphVersion: 0, graph })
    const input = {
      projectId: p.id,
      expectedGraphVersion: 1,
      nodeId,
      skills: [{ id: skill.id, version: skill.version }]
    }
    expect((await call('chat.skill.bind', input, key())).error?.code).toBe(
      'ACTIVE_PROJECT_REQUIRED'
    )
    active = p.id
    withDesktop({
      run: async (request, commit) => {
        expect(request.action).toBe('bind-skills')
        const file = openProject(p.id)!
        expect(commit?.(file.meta.graphVersion).id).toBe(p.id)
        graph.nodes[0].params.config = JSON.stringify({ agent: request.agent })
        return {
          graphVersion: saveProject({ id: p.id, expectedGraphVersion: file.meta.graphVersion, graph })!
            .graphVersion
        }
      }
    })
    expect(
      (
        await call(
          'chat.skill.bind',
          { ...input, skills: [{ id: skill.id, version: 'missing' }] },
          key()
        )
      ).error?.code
    ).toBe('SKILL_MISSING')
    const bindKey = key()
    const bound = await call('chat.skill.bind', input, bindKey)
    expect(bound.status).toBe('completed')
    expect((await call('chat.skill.bind', input, bindKey)).data).toEqual(bound.data)
    const found = await call('chat.skill.list', { projectId: p.id })
    expect((found.data as any).nodes[0].skills).toEqual(input.skills)
    // Closed-project save reads the same persisted graph without a second writer.
    active = null
    const saveInput = { projectId: p.id, expectedGraphVersion: 2, nodeId, name: '我的角色设计助手' }
    const saveKey = key()
    const saved = await call('node.library.save', saveInput, saveKey)
    expect(saved.status).toBe('completed')
    expect(saved.data).toMatchObject({ name: '我的角色设计助手', nodeCount: 1 })
    expect((await call('node.library.save', saveInput, saveKey)).data).toEqual(saved.data)
    const templates = listWorkflowTemplates().filter(entry => !isOfficialFlowId(entry.id))
    expect(templates).toHaveLength(1)
    expect(JSON.stringify(templates)).not.toContain('private-chat-history-and-attachment')
    expect(JSON.stringify(templates)).toContain('private-instructions')
    expect(
      (await call('node.library.save', { ...saveInput, expectedGraphVersion: 1 }, key())).error
        ?.code
    ).toBe('REVISION_CONFLICT')
    expect(JSON.stringify(events)).not.toContain('private-instructions')
    active = p.id
    withDesktop({
      run: async (_request, commit) => {
        commit?.(2)
        return { graphVersion: 2 } // Acknowledgement without applying the requested clear must never report saved.
      }
    })
    const lost = await call(
      'chat.skill.bind',
      { ...input, expectedGraphVersion: 2, skills: [] },
      key()
    )
    expect(lost.status).toBe('unknown')
    expect(lost.error?.code).toBe('OUTCOME_UNKNOWN')
  })

  it('pages model metadata without exposing connection configuration or probe messages', async () => {
    const host = new SqliteModelHost(getDb())
    host.saveConnection({
      id: 'conn',
      name: 'private name',
      protocol: 'openai-compatible',
      baseUrl: 'https://private.invalid/?token=secret-url',
      headers: { Authorization: 'Bearer fake-secret' },
      metadata: { private: 'private metadata' },
      enabled: false
    })
    for (const id of ['model-a', 'model-b'])
      host.saveModel({
        id,
        connectionId: 'conn',
        modelId: id,
        name: 'private model name',
        enabled: id === 'model-a',
        capabilities: [
          {
            operation: 'text.generate',
            asynchronous: false,
            streaming: false,
            acceptedAssetKinds: [],
            producedAssetKinds: [],
            controls: { secret: 'private controls' }
          }
        ]
      })
    await host.saveValidation({
      connectionId: 'conn',
      modelDefinitionId: 'model-a',
      operation: 'text.generate',
      status: 'failed',
      message: 'private failure response',
      checkedAt: new Date().toISOString()
    })
    const first = await call('model.list', { limit: 1 })
    expect(first.status).toBe('completed')
    expect(first.data).toEqual({
      models: [
        {
          id: 'model-a',
          connectionId: 'conn',
          modelId: 'model-a',
          enabled: true,
          connectionEnabled: false,
          capabilitiesTruncated: false,
          capabilities: [{ operation: 'text.generate', validation: 'failed' }]
        }
      ],
      total: 2,
      reachability: 'not-probed'
    })
    expect((await call('model.list', { offset: 1, limit: 1 })).data).toMatchObject({
      models: [{ id: 'model-b', enabled: false, capabilities: [{ validation: 'unverified' }] }]
    })
    const serialized = JSON.stringify([first, events])
    for (const secret of [
      'private.invalid',
      'secret-url',
      'fake-secret',
      'private metadata',
      'private controls',
      'private model name',
      'private failure response'
    ])
      expect(serialized).not.toContain(secret)
  })

  it('searches the shared library with pagination and exposes no component contents or paths', async () => {
    const first = createResource({
      title: 'Resource A',
      formPreset: 'prompt',
      components: [{ role: 'prompt', valueType: 'text', text: '中文私密提示词-only-fixture' }]
    })
    const second = createResource({
      title: 'Resource B',
      formPreset: 'prompt',
      components: [{ role: 'prompt', valueType: 'text', text: '中文私密提示词-only-fixture' }]
    })
    const page = await call('library.search', { query: '中文私密提示词-only-fixture', limit: 1 })
    expect(page.status).toBe('completed')
    const result = page.data as { items: Array<{ id: string }>; nextCursor: string }
    expect(result.items).toHaveLength(1)
    const next = await call('library.search', {
      query: '中文私密提示词-only-fixture',
      limit: 1,
      cursor: result.nextCursor
    })
    expect(
      new Set([...result.items, ...(next.data as typeof result).items].map((item) => item.id))
    ).toEqual(new Set([first.id, second.id]))
    expect((page.data as typeof result).items[0].id).toBe(
      searchResources({ query: '中文私密提示词-only-fixture', limit: 1 }).items[0].id
    )
    expect(JSON.stringify([page, next, events])).not.toContain('中文私密提示词-only-fixture')
    archiveResource(first.id, true)
    expect((await call('library.search', { includeArchived: false })).data).toMatchObject({
      items: [{ id: second.id }]
    })
    expect((await call('library.search', { includeArchived: true })).data).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ id: first.id, archived: true })])
    })
  })

  it('creates a single-image library resource from a local file path with idempotent admission', async () => {
    const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
    const imagePath = join(directory, 'pose-fixture.png')
    writeFileSync(imagePath, imageBytes)
    const expectedSha = createHash('sha256').update(imageBytes).digest('hex')
    const admission = key()
    const created = await call(
      'library.create_resource',
      { title: '姿势模板A', imagePath, tags: ['单人', '站立'] },
      admission
    )
    expect(created.status).toBe('completed')
    expect(created.data).toEqual({
      resourceId: expect.any(String),
      revisionId: expect.any(String),
      revisionNumber: 1,
      title: '姿势模板A',
      imageSha256: expectedSha
    })
    expect(created.idempotencyKey).toBe(admission)
    expect(
      existsSync(
        join(getDataDir(), 'library', 'blobs', expectedSha.slice(0, 2), `${expectedSha}.png`)
      )
    ).toBe(true)
    expect((await call('library.search', { query: '姿势模板A' })).data).toMatchObject({
      items: [{ title: '姿势模板A', formPreset: 'image', componentCount: 1 }]
    })
    const replay = await call(
      'library.create_resource',
      { title: '姿势模板A', imagePath, tags: ['单人', '站立'] },
      admission
    )
    expect(replay.status).toBe('completed')
    expect(replay.data).toEqual(created.data)
    expect((await call('library.search', { query: '姿势模板A' })).data).toMatchObject({
      items: [{ title: '姿势模板A' }]
    })
    expect(
      (await call('library.create_resource', { title: 'X', imagePath }, admission)).error?.code
    ).toBe('IDEMPOTENCY_CONFLICT')
    // The wire response and diagnostics carry the digest but never the source path or raw bytes.
    expect(JSON.stringify([created, replay, events])).not.toContain(imagePath)
    expect(JSON.stringify(events)).not.toContain(expectedSha)
  })

  it('rejects library.create_resource inputs without touching the library', async () => {
    const imagePath = join(directory, 'pose.png')
    writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const textPath = join(directory, 'pose.txt')
    writeFileSync(textPath, 'not an image')
    const missing = join(directory, 'missing.png')
    const subdir = join(directory, 'subdir')
    mkdirSync(subdir)
    const cases: Array<[Record<string, unknown>]> = [
      [{ title: 'T', imagePath: 'relative/pose.png' }],
      [{ title: 'T', imagePath: missing }],
      [{ title: 'T', imagePath: subdir }],
      [{ title: 'T', imagePath: textPath }],
      [{ title: '', imagePath }],
      [{ title: 'T', imagePath, tags: Array.from({ length: 21 }, (_, index) => `t${index}`) }]
    ]
    for (const [input] of cases) {
      const receipt = await call('library.create_resource', input, key())
      expect(receipt.status).toBe('failed')
      expect(receipt.error?.code).toBe('INVALID_INPUT')
    }
    expect(searchResources({ query: 'T' }).items).toHaveLength(0)
    expect((await call('library.create_resource', { title: 'T', imagePath })).error?.code).toBe(
      'IDEMPOTENCY_REQUIRED'
    )
  })

  it('reads persisted Agent task facts with project scoping and no checkpoint or output payload', async () => {
    const project = createProject('task fixture')
    const other = createProject('other fixture')
    getDb()
      .prepare(
        `INSERT INTO flow_agent_tasks
      (thread,project_id,task_id,agent_node_id,snapshot_json,skills_json,state,wait_kind,wait_revision,code,output_refs_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        'thread',
        project.id,
        'task-1',
        'agent-1',
        '{"goal":"private goal"}',
        '["private skill"]',
        'waiting',
        'human',
        3,
        'private error',
        '["private output"]'
      )
    const receipt = await call('run.get', { projectId: project.id, taskId: 'task-1' })
    expect(receipt.status).toBe('completed')
    expect(receipt.data).toEqual({
      projectId: project.id,
      taskId: 'task-1',
      source: 'flow-agent-task',
      state: 'waiting',
      waitKind: 'human',
      waitRevision: 3,
      reconcileRequired: false,
      stateReason: 'HUMAN_REQUIRED',
      allowedActions: []
    })
    expect((await call('run.get', { projectId: other.id, taskId: 'task-1' })).error?.code).toBe(
      'NOT_FOUND'
    )
    getDb().prepare("UPDATE flow_agent_tasks SET state='blocked',wait_kind='reconcile'").run()
    expect((await call('run.get', { projectId: project.id, taskId: 'task-1' })).data).toMatchObject(
      {
        state: 'blocked',
        reconcileRequired: true,
        stateReason: 'RECONCILE_REQUIRED',
        allowedActions: []
      }
    )
    getDb().prepare("UPDATE flow_agent_tasks SET state='completed'").run()
    expect((await call('run.get', { projectId: project.id, taskId: 'task-1' })).data).toMatchObject(
      {
        state: 'completed',
        reconcileRequired: false,
        stateReason: null,
        waitKind: null
      }
    )
    expect(JSON.stringify([receipt, events])).not.toMatch(
      /private goal|private skill|private error|private output/
    )
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM local_agent_operations').get()).toEqual({
      n: 0
    })
  })

  it('reports diagnostic availability and safe counters without raw incident details', async () => {
    expect((await call('diagnostics.summary')).data).toMatchObject({
      available: false,
      degraded: true
    })
    service = new LocalAccessService({
      instanceId: randomUUID(),
      appVersion: 'test',
      exportDirectory: join(directory, 'agent-exports'),
      activeProjectId: () => null,
      diagnostics: {
        health: () => ({
          available: true,
          sessionId: 'session',
          degraded: true,
          received: 12,
          written: 5,
          queueDepth: 2,
          queueBytes: 123,
          droppedTotal: 3,
          writeFailures: 2,
          badLines: 1,
          lastWriteErrorAt: 'private path',
          incidentLog: [{ at: 'now', kind: 'write', detail: 'secret incident' }]
        })
      }
    })
    const result = await call('diagnostics.summary')
    expect(result.data).toEqual({
      available: true,
      degraded: true,
      received: 12,
      written: 5,
      queueDepth: 2,
      droppedTotal: 3,
      writeFailures: 2,
      badLines: 1
    })
    expect(JSON.stringify([result, events])).not.toMatch(/secret incident|private path/)
  })

  it('rejects unbounded or undeclared query input and preserves queries when logging throws', async () => {
    for (const [operation, input] of [
      ['model.list', { limit: 101 }],
      ['model.list', { offset: -1 }],
      ['library.search', { query: 'x'.repeat(301) }],
      ['library.search', { cursor: '../' }],
      ['library.search', { includeContents: true }],
      ['run.get', { projectId: 'x', taskId: 'x', resume: true }],
      ['diagnostics.summary', { path: 'C:/private' }]
    ] as const)
      expect((await call(operation, input)).error?.code).toBe('INVALID_INPUT')
    setGatewayEventSink({
      emit: () => {
        throw new Error('logger unavailable')
      }
    })
    expect((await call('model.list')).status).toBe('completed')
    expect((await call('library.search')).status).toBe('completed')
  })

  function withDesktop(desktop: AccessDesktop): void {
    service = new LocalAccessService({
      instanceId: randomUUID(),
      appVersion: 'test',
      exportDirectory: join(directory, 'agent-exports'),
      activeProjectId: () => active,
      desktop
    })
  }

  it('reads a workflow input plan through the active desktop', async () => {
    const project = createProject('workflow-plan')
    const input = { projectId: project.id, nodeIds: ['shape:source'] }
    expect((await call('node.runPlan', input)).error?.code).toBe('ACTIVE_PROJECT_REQUIRED')
    active = project.id
    const missing = [{ nodeId: 'shape:source', title: '文本', portId: 'in-text', label: '文本', type: 'text' }]
    withDesktop({ run: async (request) => {
      expect(request).toMatchObject({ action: 'workflow-run-plan', nodeIds: input.nodeIds })
      return { graphVersion: 0, result: { nodeCount: 1, missing } }
    } })
    expect((await call('node.runPlan', input)).data).toEqual({ graphVersion: 0, nodeCount: 1, missing })
  })

  it.each(['single', 'subgraph'])('forwards explicit loop cost consent only after desktop refusal: %s', async (mode) => {
    const project = createProject('loop acceptance')
    active = project.id
    const nodeId = 'shape:loop-acceptance'
    const saved = saveProject({
      id: project.id,
      expectedGraphVersion: 0,
      graph: { nodes: [{ id: nodeId, type: 'iterate', params: {} }], edges: [], groups: [] }
    })!
    const received: boolean[] = []
    withDesktop({
      run: async (request) => {
        expect(request).toMatchObject({ action: 'execute-nodes', mode, nodeIds: [nodeId] })
        received.push(request.confirmPaidRerun === true)
        if (!request.confirmPaidRerun)
          throw new DesktopAccessError('PAID_RERUN_CONFIRM_REQUIRED', false)
        return { graphVersion: saved.graphVersion }
      }
    })
    const input = {
      projectId: project.id, expectedGraphVersion: saved.graphVersion, nodeIds: [nodeId], mode
    }
    const rejected = await call('node.execute', input, key())
    expect(rejected.error?.code).toBe('PAID_RERUN_CONFIRM_REQUIRED')
    const accepted = await call('node.execute', { ...input, confirmPaidRerun: true }, key())
    expect(accepted.status).toBe('completed')
    expect(received).toEqual([false, true])
  })

  it('routes temporary subgraph inputs to the desktop and requires explicit Dreamina logout consent', async () => {
    const project = createProject('workflow')
    active = project.id
    const nodeId = 'shape:temporary-text'
    const saved = saveProject({
      id: project.id,
      expectedGraphVersion: 0,
      graph: { nodes: [{ id: nodeId, type: 'text', params: { text: '' } }], edges: [], groups: [] }
    })!
    const run = vi.fn<AccessDesktop['run']>(async () => ({ graphVersion: saved.graphVersion }))
    withDesktop({ run })
    const inputs = [{ nodeId, portId: 'in-text', value: { kind: 'text', text: 'private temporary value' } }]
    const input = { projectId: project.id, expectedGraphVersion: saved.graphVersion, nodeIds: [nodeId], inputs }
    expect((await call('node.execute', { ...input, mode: 'single' }, key())).error?.code).toBe('INVALID_INPUT')
    expect((await call('node.execute', input, key())).status).toBe('completed')
    expect(run.mock.calls.map(([request]) => request)).toContainEqual(expect.objectContaining({ action: 'execute-nodes', inputs }))
    expect((await call('dreamina.logout', {}, key())).error?.code).toBe('LOGOUT_CONFIRM_REQUIRED')
    expect(JSON.stringify(events)).not.toContain('private temporary value')
  })

  it('flushes active edits before save/export and commits metadata with acknowledged renderer version', async () => {
    const p = createProject('before')
    active = p.id
    withDesktop({
      run: async (request, commit) => {
        const saved = saveProject({
          id: p.id,
          expectedGraphVersion: openProject(p.id)!.meta.graphVersion,
          graph: {
            nodes: [{ id: 'draft', type: 'text', params: { text: 'private unsaved text' } }],
            edges: [],
            groups: []
          }
        })!
        return {
          graphVersion: commit ? commit(saved.graphVersion).graphVersion : saved.graphVersion
        }
      }
    })
    expect(
      (await call('project.save', { projectId: p.id, expectedGraphVersion: 0 }, key())).data
    ).toEqual({ graphVersion: 1, saved: true })
    const updated = await call(
      'project.update',
      { projectId: p.id, expectedGraphVersion: 1, name: 'after' },
      key()
    )
    expect(updated.status).toBe('completed')
    expect(openProject(p.id)!.meta).toMatchObject({ name: 'after', graphVersion: 3 })
    const exported = await call(
      'project.export',
      { projectId: p.id, expectedGraphVersion: 3, fileName: 'active.canvasbundle' },
      key()
    )
    expect(exported.status).toBe('completed')
    const bundled = JSON.parse(new AdmZip((exported.data as any).path).readAsText('project.json'))
    expect((exported.data as any).sourceGraphVersion).toBe(bundled.meta.graphVersion)
    expect(bundled.meta).toMatchObject({ name: 'after', graphVersion: 4 })
    expect(bundled.nodes[0].params.text).toBe('private unsaved text')
    expect(JSON.stringify(events)).not.toContain('private unsaved text')
  })

  it('rejects stale version before desktop dispatch and checks ownership again after flush', async () => {
    const p = createProject('active')
    active = p.id
    const run = vi.fn(async () => {
      active = null
      return { graphVersion: 0 }
    })
    withDesktop({ run })
    expect(
      (await call('project.save', { projectId: p.id, expectedGraphVersion: 9 }, key())).error?.code
    ).toBe('REVISION_CONFLICT')
    expect(run).not.toHaveBeenCalled()
    expect(
      (await call('project.save', { projectId: p.id, expectedGraphVersion: 0 }, key())).status
    ).toBe('unknown')
  })

  it('checks new recovery ownership at switch admission after waiting for the current canvas', async () => {
    const current = createProject('current'),
      target = createProject('target')
    active = current.id
    withDesktop({
      run: async (_request, admit) => {
        writeFileSync(join(directory, 'projects', current.id, 'project.json.local-recovery'), '{}')
        admit!(0)
        active = target.id
        return { graphVersion: 0 }
      }
    })
    const response = await call('project.open', { projectId: target.id }, key())
    expect(response).toMatchObject({
      status: 'failed',
      error: { code: 'RESOURCE_BUSY', phase: 'recovery-ownership' }
    })
    expect(active).toBe(current.id)
  })

  it('filters project names and pages by operation time without reordering on background saves', async () => {
    const first = createProject('镜头 Ａ')
    const second = createProject('镜头 B')
    createProject('素材')
    const recent = Date.now() + 30_000
    markProjectOperated(first.id, recent)
    markProjectOperated(second.id, recent - 1000)
    expect(saveProject({ id: second.id, expectedGraphVersion: 0 })).toEqual({ graphVersion: 1 })
    expect((await call('project.list', { query: '镜头', sort: 'last-operated-asc', limit: 1 })).data)
      .toMatchObject({ total: 2, projects: [{ id: second.id, lastOperatedAt: recent - 1000 }] })
    expect((await call('project.list', { query: 'a', sort: 'last-operated-asc' })).data)
      .toMatchObject({ total: 1, projects: [{ id: first.id, lastOperatedAt: recent }] })
  })

  it('opens through the desktop and does not replay an unknown handshake', async () => {
    const p = createProject('open')
    const run = vi.fn(async () => {
      active = p.id
      return { graphVersion: 0 }
    })
    withDesktop({ run })
    const same = key()
    expect((await call('project.open', { projectId: p.id }, same)).data).toMatchObject({
      opened: true,
      meta: { id: p.id }
    })
    await call('project.open', { projectId: p.id }, same)
    expect(run).toHaveBeenCalledTimes(1)
    run.mockImplementation(async () => {
      throw new DesktopAccessError('DESKTOP_TIMEOUT', true)
    })
    const timeoutKey = key()
    expect((await call('project.open', { projectId: p.id }, timeoutKey)).status).toBe('unknown')
    expect((await call('project.open', { projectId: p.id }, timeoutKey)).status).toBe('unknown')
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('keeps pending idempotency and serializes external effects while the desktop is saving', async () => {
    const p = createProject('open')
    let finish!: (version: { graphVersion: number }) => void
    withDesktop({
      run: async () => {
        active = p.id
        return await new Promise<{ graphVersion: number }>((resolve) => {
          finish = resolve
        })
      }
    })
    const same = key()
    const pending = call('project.open', { projectId: p.id }, same)
    expect((await call('project.open', { projectId: p.id }, same)).status).toBe('unknown')
    expect((await call('project.create', { name: 'concurrent' }, key())).error?.code).toBe(
      'RESOURCE_BUSY'
    )
    finish({ graphVersion: 0 })
    expect((await pending).status).toBe('completed')
    expect((await call('project.list')).data).toMatchObject({ total: 1 })
  })

  it('declares all Active nodes with a machine-readable action matrix, only finite operations and strict schemas', async () => {
    expect(validateAccessRegistry()).toEqual([])
    expect(validateAccessRegistry(['new-node'], [])).toContain('UNDECLARED_NODE:new-node')
    expect(validateAccessRegistry(['text'], ['text', 'text'])).toContain('DUPLICATE_NODE')
    // F9：节点目录不再是"一律 planned"，而是逐节点 N1–N8 状态 + 可复核证据。
    const directory = nodeAccessDirectory()
    expect(directory).toHaveLength(ACTIVE_NODE_TYPE_IDS.length)
    expect(directory.map((n) => n.typeId)).not.toContain('director')
    for (const node of directory) {
      expect(node.actions).toHaveLength(8)
      for (const action of node.actions) {
        expect(['desktop-tested', 'contract-tested', 'implemented', 'planned', 'not-applicable']).toContain(
          action.status
        )
        expect(action.evidence.length).toBeGreaterThan(3)
      }
      // 每类节点都必须已经至少有一部分证据，不允许整行占位。
      expect(node.summary.planned).toBeLessThan(8)
    }
    // F7 解黑：受控导出目录内的包导入已开放；凭据包/工作区导入仍按明确能力范围阻断。
    for (const packageImport of ['project.import', 'project.importStructure', 'library.import'])
      expect(Object.keys(ACCESS_OPERATIONS)).toContain(packageImport)
    for (const blockedImport of ['keys.importProviders', 'workspace.import'])
      expect(Object.keys(ACCESS_OPERATIONS)).not.toContain(blockedImport)
    expect(
      toolInputSchema('project.create').safeParse({
        input: { name: 'ok', snapshot: {} },
        idempotencyKey: key()
      }).success
    ).toBe(false)
    expect(toolInputSchema('project.create').safeParse({ input: { name: 'ok' } }).success).toBe(
      false
    )
  })

  it('creates once, persists receipts across restart, rejects a different intent', async () => {
    const same = key()
    const a = await call('project.create', { name: 'private-project-body' }, same)
    expect(a.status).toBe('completed')
    const second = new LocalAccessService({
      instanceId: randomUUID(),
      appVersion: 'test',
      exportDirectory: join(directory, 'agent-exports'),
      activeProjectId: () => null
    })
    service = second
    const b = await call('project.create', { name: 'private-project-body' }, same)
    expect(b.data).toEqual(a.data)
    expect(((await call('project.list')).data as any).total).toBe(1)
    expect((await call('project.create', { name: 'changed' }, same)).error?.code).toBe(
      'IDEMPOTENCY_CONFLICT'
    )
    expect(JSON.stringify(events)).not.toContain('private-project-body')
  })

  it('rejects expired keys before a side effect, including after receipt pruning', async () => {
    expect(
      (
        await call(
          'project.create',
          { name: 'expired' },
          `${Date.now() - ACCESS_KEY_TTL_MS - 1000}:${randomUUID()}`
        )
      ).error?.code
    ).toBe('IDEMPOTENCY_EXPIRED')
    expect(((await call('project.list')).data as any).total).toBe(0)
  })

  it('turns abandoned receipts into unknown without replaying', async () => {
    const same = key()
    await call('project.create', { name: 'original' }, same)
    getDb().prepare("UPDATE local_agent_operations SET status='pending'").run()
    service = new LocalAccessService({
      instanceId: randomUUID(),
      appVersion: 'test',
      exportDirectory: join(directory, 'agent-exports'),
      activeProjectId: () => null
    })
    expect(await call('project.create', { name: 'original' }, same)).toMatchObject({
      status: 'unknown',
      error: { code: 'OUTCOME_UNKNOWN' }
    })
    expect(((await call('project.list')).data as any).total).toBe(1)
  })

  it('renames and saves through normal snapshots while preserving graph and text', async () => {
    const p = createProject('before')
    saveProject({
      id: p.id,
      expectedGraphVersion: 0,
      graph: {
        nodes: [{ id: 'n', type: 'json', params: { text: '{"keep":true}', config: {} } }],
        edges: [],
        groups: []
      }
    })
    const rename = await call(
      'project.rename',
      { projectId: p.id, name: 'after', expectedGraphVersion: 1 },
      key()
    )
    expect(rename.status).toBe('completed')
    expect((rename.data as any).meta.graphVersion).toBe(2)
    expect(
      (await call('project.save', { projectId: p.id, expectedGraphVersion: 1 }, key())).error?.code
    ).toBe('REVISION_CONFLICT')
    expect(
      (await call('project.save', { projectId: p.id, expectedGraphVersion: 2 }, key())).status
    ).toBe('completed')
    const file = openProject(p.id)!
    expect(file.meta.name).toBe('after')
    expect(file.meta.graphVersion).toBe(3)
    expect((file.nodes[0].params as any).text).toBe('{"keep":true}')
    expect(
      JSON.parse(readFileSync(join(directory, 'projects', p.id, 'project.json'), 'utf8')).meta.name
    ).toBe('after')
  })

  it('blocks UI-owned projects without changing disk, even for export', async () => {
    const p = createProject('busy')
    active = p.id
    for (const op of ['project.rename', 'project.save', 'project.export']) {
      const input = {
        projectId: p.id,
        expectedGraphVersion: 0,
        ...(op === 'project.rename' ? { name: 'changed' } : {}),
        ...(op === 'project.export' ? { fileName: 'busy.canvasbundle' } : {})
      }
      expect((await call(op, input, key())).error?.code).toBe('RESOURCE_BUSY')
    }
    expect(openProject(p.id)?.meta.graphVersion).toBe(0)
  })

  it('refuses pending/unknown Flow occupancy even when the project is closed', async () => {
    const p = createProject('occupied')
    getDb()
      .prepare(
        'INSERT INTO flow_coordination_runs(project_id,node_id,task_id,body_json) VALUES (?,?,?,?)'
      )
      .run(p.id, 'node', 'task', '{}')
    getDb()
      .prepare('INSERT INTO flow_coordination_scope(project_id,node_id,task_id) VALUES (?,?,?)')
      .run(p.id, 'node', 'task')
    expect(
      (await call('project.save', { projectId: p.id, expectedGraphVersion: 0 }, key())).error?.code
    ).toBe('RESOURCE_BUSY')
  })

  it('does not overwrite or export around an unresolved desktop recovery copy', async () => {
    const p = createProject('recovery')
    writeFileSync(
      join(directory, 'projects', p.id, 'project.json.local-recovery'),
      JSON.stringify({ graph: { nodes: [{ text: 'unsaved-recovery' }] } })
    )
    expect(
      (await call('project.save', { projectId: p.id, expectedGraphVersion: 0 }, key())).error?.phase
    ).toBe('recovery-ownership')
    expect(
      (
        await call(
          'project.export',
          { projectId: p.id, expectedGraphVersion: 0, fileName: 'stale.canvasbundle' },
          key()
        )
      ).error?.phase
    ).toBe('recovery-ownership')
    expect(
      readFileSync(join(directory, 'projects', p.id, 'project.json.local-recovery'), 'utf8')
    ).toContain('unsaved-recovery')
    expect(openProject(p.id)?.meta.graphVersion).toBe(0)
  })

  it('exports atomically, strips credentials and never overwrites existing files', async () => {
    const p = createProject('export')
    saveProject({
      id: p.id,
      expectedGraphVersion: 0,
      graph: {
        nodes: [
          {
            id: 'node',
            type: 'text',
            params: { config: { apiKey: 'fake-secret-key' }, text: 'private-fixture-body' }
          }
        ],
        edges: [],
        groups: []
      }
    })
    const input = { projectId: p.id, expectedGraphVersion: 1, fileName: 'output.canvasbundle' }
    const result = await call('project.export', input, key())
    expect(result.status).toBe('completed')
    const file = (result.data as any).path
    const zip = new AdmZip(file)
    const text = zip.readAsText('project.json')
    expect(text).not.toContain('fake-secret-key')
    expect(text).toContain('private-fixture-body')
    expect((await call('project.export', input, key())).error?.code).toBe('OUTPUT_EXISTS')
    expect(readdirSync(join(directory, 'agent-exports'))).toEqual(['output.canvasbundle'])
    expect(JSON.stringify(events)).not.toContain('private-fixture-body')
    expect(JSON.stringify(events)).not.toContain(directory)
  })

  it('refuses incomplete media without publishing or leaving temporary bundles', async () => {
    const p = createProject('missing')
    getDb()
      .prepare('INSERT INTO media(id,kind,mime,path,size_bytes,created_at) VALUES (?,?,?,?,?,?)')
      .run('missing', 'image', 'image/png', `projects/${p.id}/media/missing.png`, 1, Date.now())
    expect(
      (
        await call(
          'project.export',
          { projectId: p.id, expectedGraphVersion: 0, fileName: 'missing.canvasbundle' },
          key()
        )
      ).error?.code
    ).toBe('EXPORT_INCOMPLETE')
    expect(readdirSync(join(directory, 'agent-exports'))).toEqual([])
  })

  it('rejects dangling snapshot/result media references even when the media index has lost the row', async () => {
    const p = createProject('dangling')
    saveProject({
      id: p.id,
      expectedGraphVersion: 0,
      graph: {
        nodes: [
          {
            id: 'asset',
            type: 'image',
            params: { mediaId: 'unindexed', mediaPath: `projects/${p.id}/media/unindexed.png` }
          }
        ],
        edges: [],
        groups: []
      }
    })
    expect(
      (
        await call(
          'project.export',
          { projectId: p.id, expectedGraphVersion: 1, fileName: 'dangling.canvasbundle' },
          key()
        )
      ).error?.code
    ).toBe('EXPORT_INCOMPLETE')
    expect(readdirSync(join(directory, 'agent-exports'))).toEqual([])
  })

  it('rejects traversal, project imports, forged fields and instance mismatch', async () => {
    expect((await call('project.get', { projectId: '../secret' })).error?.code).toBe(
      'INVALID_INPUT'
    )
    expect(
      (
        await call(
          'project.export',
          { projectId: 'safe', expectedGraphVersion: 0, fileName: '../escape.canvasbundle' },
          key()
        )
      ).error?.code
    ).toBe('INVALID_INPUT')
    // 解黑后仍无“任意导入”后门：空输入在 schema 校验阶段被拒，只有受控目录内的包路径可进入业务。
    expect((await call('project.import', {})).error?.code).toBe('INVALID_INPUT')
    expect(
      (
        await service.dispatch({
          apiVersion: 1,
          operationVersion: 1,
          operationId: 'project.list',
          requestId: randomUUID(),
          expectedDataStoreId: randomUUID(),
          input: {}
        })
      ).error?.code
    ).toBe('INSTANCE_MISMATCH')
  })

  it('pairs each started operation with one terminal and logger failure cannot change business result', async () => {
    const p = createProject('lifecycle')
    await call('project.get', { projectId: p.id })
    await call('project.save', { projectId: p.id, expectedGraphVersion: 0 }, key())
    await call('project.save', { projectId: p.id, expectedGraphVersion: 0 }, key())
    const starts = events.filter((e) => e.event === 'agent.access.started')
    expect(starts).toHaveLength(3)
    for (const begin of starts)
      expect(
        events.filter(
          (e) =>
            e.traceId === begin.traceId &&
            ['agent.access.completed', 'agent.access.failed', 'agent.access.unknown'].includes(
              e.event
            )
        )
      ).toHaveLength(1)
    setGatewayEventSink({
      emit: () => {
        throw new Error('private log failure')
      }
    })
    expect((await call('project.create', { name: 'logger-failed' }, key())).status).toBe(
      'completed'
    )
    expect(
      AccessResponseSchema.safeParse(await call('project.get', { projectId: p.id })).success
    ).toBe(true)
  })

  it.each([
    ['missing', undefined],
    ['malformed', '{'],
    ['incomplete', '{"apiVersion":1,"token":"PRIVATE_DESCRIPTOR"}']
  ] as const)('rejects a mutation before transport with a %s descriptor', async (_, raw) => {
    const access = join(directory, 'agent-access')
    const descriptor = join(access, 'connection.json')
    if (raw !== undefined) {
      mkdirSync(access, { mode: 0o700 })
      writeFileSync(descriptor, raw, { mode: 0o600 })
    }
    const idempotencyKey = key()
    const result = await callLocalOperation(
      'project.create',
      { input: { name: 'PRIVATE_MUTATION' }, idempotencyKey },
      directory
    )
    expect(result).toMatchObject({
      status: 'failed',
      idempotencyKey,
      error: { code: 'APP_NOT_RUNNING', phase: 'connect', retryable: false }
    })
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE_DESCRIPTOR|PRIVATE_MUTATION/)
    if (raw === undefined) expect(existsSync(access)).toBe(false)
    else expect(readFileSync(descriptor, 'utf8')).toBe(raw)
    expect(((await call('project.list')).data as any).total).toBe(0)
  })

  it('serves actual local IPC and fails closed when the application is unavailable', async () => {
    server = await startLocalAccessServer({
      dataDirectory: directory,
      appVersion: 'test',
      activeProjectId: () => null
    }).catch((error) => rethrowNativeListenFailure(error, directory))
    const response = await callLocalOperation(
      'project.create',
      { input: { name: 'through-transport' }, idempotencyKey: key() },
      directory
    )
    expect(response.status).toBe('completed')
    expect(((await call('project.list')).data as any).total).toBe(1)
    expect(JSON.stringify(events)).not.toContain('through-transport')
    expect(
      (await callLocalOperation('app.status', { input: {} }, join(directory, 'absent'))).error?.code
    ).toBe('APP_NOT_RUNNING')
  })

  it('requires a successful ACL probe and an explicit verdict without leaking child output', () => {
    expect(() => checkAclProbe({ status: 0, stdout: 'VERIFIED\r\n' })).not.toThrow()
    for (const reason of [
      'OWNER',
      'UNPROTECTED',
      'RULE_COUNT',
      'INHERITED',
      'PRINCIPAL',
      'RIGHTS',
      'NOT_ALLOW'
    ]) {
      expect(() => checkAclProbe({ status: 1, stdout: reason })).toThrow(
        new Error('WINDOWS_ACL:' + reason)
      )
    }
    const secret = 'sensitive-account-or-path'
    for (const [status, stdout, expected] of [
      [0, '', 'BAD_OUTPUT'],
      [0, 'VERIFIED\n' + secret, 'BAD_OUTPUT'],
      [1, 'VERIFIED', 'PROCESS'],
      [1, 'OWNER:' + secret, 'PROCESS'],
      [null, 'VERIFIED', 'PROCESS'],
      [2, secret, 'COMPILE'],
      [3, secret, 'READ']
    ] as const) {
      expect(() => checkAclProbe({ status, stdout })).toThrow(new Error('WINDOWS_ACL:' + expected))
    }
    const error = Object.assign(new Error(secret), { code: 'ETIMEDOUT' })
    expect(() => checkAclProbe({ status: null, stdout: secret, error })).toThrow(
      new Error('WINDOWS_ACL:TIMEOUT')
    )
    expect(() =>
      checkAclProbe({ status: 0, stdout: 'VERIFIED', error: new Error(secret) })
    ).toThrow(new Error('WINDOWS_ACL:SPAWN'))
  })

  it('publishes a connection descriptor accessible only to its owner', async () => {
    server = await startLocalAccessServer({
      dataDirectory: directory,
      appVersion: 'test',
      activeProjectId: () => null
    }).catch((error) => rethrowNativeListenFailure(error, directory))
    const descriptorPath = join(directory, 'agent-access', 'connection.json')
    if (process.platform === 'win32') checkWindowsDescriptor(descriptorPath)
    else expect(statSync(descriptorPath).mode & 0o777).toBe(0o600)
  })

  it('refuses unauthenticated and stale-instance transport messages before business dispatch', async () => {
    server = await startLocalAccessServer({
      dataDirectory: directory,
      appVersion: 'test',
      activeProjectId: () => null
    }).catch((error) => rethrowNativeListenFailure(error, directory))
    const descriptorPath = join(directory, 'agent-access', 'connection.json')
    const descriptor = JSON.parse(readFileSync(descriptorPath, 'utf8'))
    // Exercise both the length check and a different token of the correct length.
    const wrongToken = (descriptor.token[0] === '0' ? '1' : '0') + descriptor.token.slice(1)
    for (const changed of [{ token: 'bad' }, { token: wrongToken }, { instanceId: randomUUID() }]) {
      const replyBytes = await new Promise<number>((resolveReply, reject) => {
        const socket = createConnection(descriptor.endpoint)
        let sent = false
        let received = 0
        socket.setTimeout(3000, () => {
          socket.destroy()
          reject(new Error('AUTH_TIMEOUT'))
        })
        socket.on('connect', () =>
          socket.write(
            JSON.stringify({
              token: descriptor.token,
              instanceId: descriptor.instanceId,
              ...changed,
              request: {
                apiVersion: 1,
                operationVersion: 1,
                operationId: 'project.create',
                requestId: randomUUID(),
                expectedDataStoreId: descriptor.dataStoreId,
                idempotencyKey: key(),
                input: { name: 'unauthorized' }
              }
            }) + '\n',
            (error) => {
              if (error) reject(new Error('AUTH_WRITE_FAILED'))
              else sent = true
            }
          )
        )
        socket.on('data', (chunk) => {
          received += chunk.length
        })
        socket.on('error', (error: NodeJS.ErrnoException) => {
          if (!sent || (error.code !== 'ECONNRESET' && error.code !== 'EPIPE'))
            reject(new Error('AUTH_TRANSPORT_FAILED'))
        })
        socket.on('close', () => {
          if (!sent) reject(new Error('AUTH_NOT_SENT'))
          else resolveReply(received)
        })
      })
      expect(replyBytes).toBe(0)
    }
    expect(((await call('project.list')).data as any).total).toBe(0)
    expect(events.some((e) => e.attributes?.operation === 'project.create')).toBe(false)
  })

  it('never starts a mutation if receipt admission fails and never replays a lost final receipt', async () => {
    getDb().exec(
      "CREATE TRIGGER deny_access_admission BEFORE INSERT ON local_agent_operations BEGIN SELECT RAISE(ABORT,'test'); END;"
    )
    expect((await call('project.create', { name: 'not-created' }, key())).status).toBe('failed')
    expect(((await call('project.list')).data as any).total).toBe(0)
    getDb().exec('DROP TRIGGER deny_access_admission')
    getDb().exec(
      "CREATE TRIGGER deny_access_receipt BEFORE UPDATE ON local_agent_operations BEGIN SELECT RAISE(ABORT,'test'); END;"
    )
    const same = key()
    expect((await call('project.create', { name: 'created-once' }, same)).status).toBe('unknown')
    expect((await call('project.create', { name: 'created-once' }, same)).status).toBe('unknown')
    expect(((await call('project.list')).data as any).total).toBe(1)
    getDb().exec('DROP TRIGGER deny_access_receipt')
  })

  it('blocks stale generated contracts and unacknowledged protected-source changes', async () => {
    const snapshot = JSON.parse(
      readFileSync('docs/local-agent-access/generated/contracts.json', 'utf8')
    )
    snapshot.operations.pop()
    const stale = join(directory, 'stale-contract.json')
    writeFileSync(stale, JSON.stringify(snapshot))
    const run = (args: string[]) =>
      spawnSync(process.execPath, ['scripts/check-agent-access.cjs', ...args], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        encoding: 'utf8',
        timeout: 15000
      })
    const staleResult = run(['--snapshot-file', stale])
    expect(staleResult.status).not.toBe(0)
    expect(staleResult.stderr).toContain('Generated contract is stale')
    const impact = join(directory, 'missing-impact.json')
    writeFileSync(
      impact,
      JSON.stringify({ reason: 'test missing source acknowledgement', sourceHashes: {} })
    )
    const missing = run(['--impact-file', impact])
    expect(missing.status).not.toBe(0)
    expect(missing.stderr).toMatch(/Protected source|Generated contract is stale/)
  })

  it('clones a closed project at a fixed version without touching the source', async () => {
    const p = createProject('clone-source')
    saveProject({
      id: p.id,
      expectedGraphVersion: 0,
      graph: {
        nodes: [{ id: 'n', type: 'json', params: { text: '{"keep":true}', config: {} } }],
        edges: [],
        groups: []
      }
    })
    const cloneKey = key()
    const cloned = await call(
      'project.clone',
      { projectId: p.id, expectedGraphVersion: 1, name: 'clone-target' },
      cloneKey
    )
    expect(cloned.status).toBe('completed')
    expect((cloned.data as any).meta).toMatchObject({ name: 'clone-target', graphVersion: 0 })
    expect((cloned.data as any).saved).toBe(true)
    expect((cloned.data as any).meta.id).not.toBe(p.id)
    expect(
      (
        await call(
          'project.clone',
          { projectId: p.id, expectedGraphVersion: 1, name: 'clone-target' },
          cloneKey
        )
      ).data
    ).toEqual(cloned.data)
    const source = openProject(p.id)!
    expect(source.meta.graphVersion).toBe(1)
    expect((source.nodes[0].params as any).text).toBe('{"keep":true}')
    const copy = openProject((cloned.data as any).meta.id)!
    expect(copy.nodes[0].id).not.toBe('n')
    expect((copy.nodes[0].params as any).text).toBe('{"keep":true}')
    expect(
      (
        await call(
          'project.clone',
          { projectId: p.id, expectedGraphVersion: 0, name: 'stale' },
          key()
        )
      ).error?.code
    ).toBe('REVISION_CONFLICT')
    expect(
      (
        await call(
          'project.clone',
          { projectId: 'missing', expectedGraphVersion: 0, name: 'x' },
          key()
        )
      ).error?.code
    ).toBe('NOT_FOUND')
  })

  it('clones an active source only after the flush handshake and never logs its text', async () => {
    const p = createProject('active-clone')
    active = p.id
    let flushed = 0
    withDesktop({
      run: async (request) => {
        expect(request.action).toBe('flush')
        const saved = saveProject({
          id: p.id,
          expectedGraphVersion: openProject(p.id)!.meta.graphVersion,
          graph: {
            nodes: [{ id: 'draft', type: 'text', params: { text: 'private flush clone' } }],
            edges: [],
            groups: []
          }
        })!
        flushed++
        return { graphVersion: saved.graphVersion }
      }
    })
    const cloned = await call(
      'project.clone',
      { projectId: p.id, expectedGraphVersion: 0, name: 'active-clone-copy' },
      key()
    )
    expect(cloned.status).toBe('completed')
    expect(flushed).toBe(1)
    const copy = openProject((cloned.data as any).meta.id)!
    expect((copy.nodes[0].params as any).text).toBe('private flush clone')
    expect(copy.meta.graphVersion).toBe(0)
    expect(JSON.stringify(events)).not.toContain('private flush clone')
  })

  it('prechecks delete impact and withholds tokens for occupied targets', async () => {
    const closed = createProject('precheck-closed')
    saveProject({
      id: closed.id,
      expectedGraphVersion: 0,
      graph: {
        nodes: [{ id: 'n', type: 'json', params: { text: '{}', config: {} } }],
        edges: [],
        groups: []
      }
    })
    const pre = await call('project.delete.precheck', { projectId: closed.id })
    expect(pre.status).toBe('completed')
    expect(pre.data).toMatchObject({
      projectId: closed.id,
      graphVersion: 1,
      blockers: [],
      impact: { nodeCount: 1, edgeCount: 0, groupCount: 0, libraryUsageCount: 0 }
    })
    expect(typeof (pre.data as any).impactToken).toBe('string')
    expect((pre.data as any).expiresAt).toBeGreaterThan(Date.now())
    const busy = createProject('precheck-busy')
    getDb()
      .prepare(
        'INSERT INTO flow_coordination_runs(project_id,node_id,task_id,body_json) VALUES (?,?,?,?)'
      )
      .run(busy.id, 'node', 'task', '{}')
    getDb()
      .prepare('INSERT INTO flow_coordination_scope(project_id,node_id,task_id) VALUES (?,?,?)')
      .run(busy.id, 'node', 'task')
    const busyPre = await call('project.delete.precheck', { projectId: busy.id })
    expect((busyPre.data as any).blockers).toEqual(['TASK_OCCUPANCY'])
    expect((busyPre.data as any).impactToken).toBeUndefined()
  })

  it('rejects delete without a token, with a forged token and after fact drift', async () => {
    const p = createProject('delete-guarded')
    saveProject({
      id: p.id,
      expectedGraphVersion: 0,
      graph: {
        nodes: [{ id: 'n', type: 'json', params: { text: '{}', config: {} } }],
        edges: [],
        groups: []
      }
    })
    expect((await call('project.delete', { projectId: p.id }, key())).error?.code).toBe(
      'IMPACT_CONFIRM_REQUIRED'
    )
    expect(
      (
        await call(
          'project.delete',
          { projectId: p.id, impactToken: `${'9'.repeat(13)}.${'0'.repeat(64)}` },
          key()
        )
      ).error?.code
    ).toBe('IMPACT_TOKEN_INVALID')
    const pre = await call('project.delete.precheck', { projectId: p.id })
    saveProject({ id: p.id, expectedGraphVersion: 1, graph: { nodes: [], edges: [], groups: [] } })
    expect(
      (
        await call(
          'project.delete',
          { projectId: p.id, impactToken: (pre.data as any).impactToken },
          key()
        )
      ).error?.code
    ).toBe('IMPACT_TOKEN_INVALID')
    expect(openProject(p.id)).not.toBeNull()
    const deletes = events.filter(
      (e) => e.event === 'agent.access.started' && e.attributes?.operation === 'project.delete'
    )
    expect(deletes.length).toBe(3)
    for (const start of deletes)
      expect(
        events.filter(
          (e) =>
            e.traceId === start.traceId &&
            ['agent.access.completed', 'agent.access.failed', 'agent.access.unknown'].includes(
              e.event
            )
        ).length
      ).toBe(1)
  })

  it('deletes a confirmed project, keeps receipts and never touches same-named projects', async () => {
    const p = createProject('delete-me')
    saveProject({
      id: p.id,
      expectedGraphVersion: 0,
      graph: {
        nodes: [{ id: 'n', type: 'json', params: { text: '{}', config: {} } }],
        edges: [],
        groups: []
      }
    })
    const pre = await call('project.delete.precheck', { projectId: p.id })
    const deleteKey = key()
    const deleted = await call(
      'project.delete',
      { projectId: p.id, impactToken: (pre.data as any).impactToken },
      deleteKey
    )
    expect(deleted.status).toBe('completed')
    expect(deleted.data).toEqual({ deleted: true, projectId: p.id, graphVersion: 1 })
    expect(openProject(p.id)).toBeNull()
    expect(existsSync(join(directory, 'projects', p.id))).toBe(false)
    const replay = await call(
      'project.delete',
      { projectId: p.id, impactToken: (pre.data as any).impactToken },
      deleteKey
    )
    expect(replay.data).toEqual(deleted.data)
    expect((await call('project.delete.precheck', { projectId: p.id })).error?.code).toBe(
      'NOT_FOUND'
    )
    const namesake = createProject('delete-me')
    expect(openProject(namesake.id)).not.toBeNull()
    expect(namesake.id).not.toBe(p.id)
  })

  it('never deletes the open desktop project regardless of tokens', async () => {
    const p = createProject('open-stays')
    active = p.id
    withDesktop({
      run: async () => {
        throw new Error('delete must not run a desktop handshake')
      }
    })
    const pre = await call('project.delete.precheck', { projectId: p.id })
    expect((pre.data as any).blockers).toContain('ACTIVE_PROJECT')
    expect((pre.data as any).impactToken).toBeUndefined()
    expect(
      (await call('project.delete', { projectId: p.id, impactToken: 'x' }, key())).error?.phase
    ).toBe('desktop-ownership')
    expect(openProject(p.id)).not.toBeNull()
    expect(existsSync(join(directory, 'projects', p.id))).toBe(true)
  })
})

it('G07/I09 live CLI and real MCP stdio: default contract is unchanged and opt-in exposes exclusive groups',async()=>{
  server=await startLocalAccessServer({dataDirectory:directory,appVersion:'fixture',activeProjectId:()=>null}).catch(e=>rethrowNativeListenFailure(e,directory))
  const cliPath=currentCli(), file=join(directory,'catalog.json')
  const client=new Client({name:'v2-independent',version:'1'},{capabilities:{}})
  const transport=new StdioClientTransport({command:process.execPath,args:[cliPath,'mcp','serve','--profile','full','--data-dir',directory],env:{ELECTRON_RUN_AS_NODE:'1'},stderr:'pipe'})
  const cli=()=>new Promise<{data:{ports:{in:Array<{id:string;exclusiveGroup?:string}>}}}>((resolve,reject)=>{
    const cp=spawn(process.execPath,[cliPath,'node','type','get','--data-dir',directory,'--input-file',file],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:['ignore','pipe','pipe']})
    let out='',err='';cp.stdout.on('data',s=>out+=s);cp.stderr.on('data',s=>err=(err+s).slice(-512));cp.on('error',reject)
    cp.on('close',code=>{try{if(code!==0)throw Error('CLI '+code+' '+diagnostic(err||out));resolve(JSON.parse(out))}catch(e){reject(e)}})
  })
  try{
    await client.connect(transport)
    for(const include of [undefined,false,true]){
      const input={typeId:'video-clip',...(include===undefined?{}:{includeInputContracts:include})}
      writeFileSync(file,JSON.stringify({input}))
      const [a,m]=await Promise.all([cli(),client.callTool({name:'node_type_get',arguments:{input}})])
      expect(m.structuredContent).toMatchObject({data:a.data})
      for(const id of ['in-audio','in-video']){
        const port=a.data.ports.in.find(p=>p.id===id)
        expect(port).toBeDefined()
        if(include)expect(port!.exclusiveGroup).toBe('source-media')
        else expect(port).not.toHaveProperty('exclusiveGroup')
      }
    }
  }finally{await client.close()}
},100000)

it('G07/I09 real CLI and MCP deny wrong option and cannot report an open workspace when none is running',async()=>{
  const cliPath=currentCli(),file=join(directory,'isolated-no-host.json')
  const client=new Client({name:'v2-contract-offline',version:'1'},{capabilities:{}})
  await client.connect(new StdioClientTransport({command:process.execPath,args:[cliPath,'mcp','serve','--profile','full','--data-dir',directory],env:{ELECTRON_RUN_AS_NODE:'1'},stderr:'pipe'}))
  try{
    for(const [value,code] of [['not-a-boolean','INVALID_INPUT'],[true,'APP_NOT_RUNNING']] as const){
      const payload={input:{typeId:'video-clip',includeInputContracts:value}};writeFileSync(file,JSON.stringify(payload))
      const response=spawnSync(process.execPath,[cliPath,'node','type','get','--input-file',file,'--data-dir',directory],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},encoding:'utf8',windowsHide:true,timeout:30000})
      expect(response.status).not.toBe(0)
      expect(JSON.parse(response.stdout)).toMatchObject({error:{code}})
      const m=await client.callTool({name:'node_type_get',arguments:payload})
      expect(m.structuredContent).toMatchObject({error:{code}})
    }
  }finally{await client.close()}
},100000)
