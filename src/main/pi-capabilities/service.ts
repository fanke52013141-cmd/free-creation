import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import {
  PiCapabilityBindingSchema,
  PiCapabilityScopeSchema,
  PiCapabilityRequestSchema,
  parsePiSkill,
  type PiCapabilityBinding,
  type PiCapabilityCatalog,
  type PiCapabilityRequest,
  type PiCapabilityScope
} from '../../shared/pi-capabilities'
import { digest, fail, observe } from './errors'
import { checkedArguments, endpointOf, localFile, withMcp } from './mcp'
import type { PiNodeTools, PiRunScope, PiTool } from './runtime'
import {
  PiCapabilityStore,
  type SavedServer,
  type SkillRef,
  type Grant,
  type SavedTool,
  type SavedSkill
} from './store'

interface Options {
  isActive: (scope: PiCapabilityScope) => boolean
  confirm: (prompt: string) => Promise<boolean>
  chooseLocal?: () => Promise<string | undefined>
  seal?: (plain: string) => string
  unseal?: (secret: string) => string
}
type Run = { scope: PiCapabilityScope; revision: string; controller: AbortController }
function ref({ id, version, contentHash }: SkillRef): SkillRef {
  return { id, version, contentHash }
}
function scopeOf({ projectId, nodeId, kind }: PiCapabilityScope): PiCapabilityScope {
  const parsed = PiCapabilityScopeSchema.safeParse({ projectId, nodeId, kind })
  return parsed.success ? parsed.data : fail('PI_INVALID_INPUT')
}
function safePreview(text: string): string {
  // Escape direction controls, terminal controls and user-supplied line breaks in native dialogs.
  return JSON.stringify(text).replace(/[\u202a-\u202e\u2066-\u2069]/g, '\uFFFD')
}
function textArgs(...keys: string[]): Record<string, unknown> {
  return {
    type: 'object',
    properties: Object.fromEntries(
      keys.map((k) => [k, { type: 'string', minLength: 1, maxLength: 300 }])
    ),
    required: keys,
    additionalProperties: false
  }
}
function assertNotCancelled(signal: AbortSignal): void {
  if (signal.aborted) fail('PI_CANCELLED')
}
function promptWithCancellation(promise: Promise<boolean>, signal: AbortSignal): Promise<boolean> {
  assertNotCancelled(signal)
  return new Promise((resolve, reject) => {
    const cancel = (): void => resolve(false)
    signal.addEventListener('abort', cancel, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
}

/** The only authorization authority. A config or external client may request references, never grant them. */
export class PiCapabilityService {
  private readonly store: PiCapabilityStore
  private readonly runs = new Set<Run>()
  private readonly epochs = new Map<string, number>()
  constructor(
    db: Database.Database,
    private readonly options: Options
  ) {
    this.store = new PiCapabilityStore(db)
  }
  private active(scope: PiCapabilityScope): void {
    if (!this.options.isActive(scope)) fail('PI_PROJECT_INACTIVE')
  }
  private async consent(
    scope: PiCapabilityScope,
    label: string,
    signal?: AbortSignal
  ): Promise<void> {
    this.active(scope)
    if (signal) assertNotCancelled(signal)
    const result = this.options.confirm(
      '项目 ' + scope.projectId + ' · ' + scope.kind + ' · ' + scope.nodeId + '\n\n' + label
    )
    const allowed = signal ? await promptWithCancellation(result, signal) : await result
    if (signal) assertNotCancelled(signal)
    this.active(scope)
    if (allowed !== true) fail('PI_CONFIRM_REQUIRED')
  }
  private token(server: SavedServer): string {
    if (!server.secret) return ''
    try {
      const plain = this.options.unseal?.(server.secret)
      if (!plain || !/^[\x21-\x7e]{1,4096}$/.test(plain)) fail('PI_SECRET_UNAVAILABLE')
      return plain
    } catch {
      fail('PI_SECRET_UNAVAILABLE')
    }
  }
  private invalidate(projectId: string): void {
    this.epochs.set(projectId, (this.epochs.get(projectId) ?? 0) + 1)
    for (const run of this.runs)
      if (
        run.scope.projectId === projectId &&
        this.store.grant(run.scope)?.revision !== run.revision
      ) {
        run.controller.abort()
        this.runs.delete(run)
      }
  }
  private resolve(
    scope: PiCapabilityScope,
    binding: PiCapabilityBinding
  ): { skills: SavedSkill[]; tools: Array<{ server: SavedServer; tool: SavedTool }> } {
    const skills = binding.skills.map((r) => {
      const current = this.store.skill(scope.projectId, r)
      if (current.contentHash !== r.contentHash) fail('PI_REVISION_MISMATCH')
      if (!current.installed || !current.enabled) fail('PI_DISABLED')
      return current
    })
    const tools = binding.tools.map((r) => {
      const server = this.store.server(scope.projectId, r.serverId)
      const tool = server.tools.find((item) => item.name === r.name)
      if (!server.enabled) fail('PI_DISABLED')
      if (!tool || tool.contentHash !== r.contentHash) fail('PI_REVISION_MISMATCH')
      return { server, tool }
    })
    return { skills, tools }
  }
  async dispatch(
    raw: unknown,
    origin: 'desktop' | 'external' = 'desktop'
  ): Promise<PiCapabilityCatalog> {
    const parsed = PiCapabilityRequestSchema.safeParse(raw)
    const scope = parsed.success ? scopeOf(parsed.data) : undefined
    return observe(scope, parsed.success ? parsed.data.action : 'invalid', async () => {
      if (!parsed.success || !scope) fail('PI_INVALID_INPUT')
      this.active(scope)
      const request = parsed.data
      if (request.action !== 'list') {
        await this.change(scope, request, origin)
        this.invalidate(scope.projectId)
      }
      this.active(scope)
      return this.store.catalog(scope)
    })
  }
  private async change(
    scope: PiCapabilityScope,
    request: Exclude<PiCapabilityRequest, { action: 'list' }>,
    origin: 'desktop' | 'external'
  ): Promise<void> {
    const { projectId } = scope
    const epoch = this.epochs.get(projectId)
    const check = (): void => {
      this.active(scope)
      if (this.epochs.get(projectId) !== epoch) fail('PI_REVISION_MISMATCH')
    }
    const authorize = async (label: string, required = true): Promise<void> => {
      if (required || origin === 'external')
        await this.consent(
          scope,
          (origin === 'external' ? '来自 CLI / MCP 的操作：\n' : '') + label
        )
      check()
    }
    switch (request.action) {
      case 'install-skill': {
        let skill
        try {
          const parsed = parsePiSkill(request.entries)
          // Pin source metadata as well as instructions and every reference; file order is immaterial.
          const sourceHash = digest(
            [...request.entries].sort((a, b) => (a.path === b.path ? 0 : a.path < b.path ? -1 : 1))
          )
          skill = { ...parsed, sourceHash }
        } catch {
          fail('PI_SKILL_INVALID')
        }
        const summary =
          safePreview(skill.name) +
          ' ' +
          skill.id +
          '@' +
          skill.version +
          '\n' +
          digest(skill) +
          '\n' +
          safePreview(skill.description) +
          '\n资源：' +
          safePreview(Object.keys(skill.resources).join('、')) +
          '\n指令预览：' +
          safePreview(skill.instructions.slice(0, 500))
        await authorize(
          (request.trusted
            ? '加入本项目的可信候选目录（不自动启用或授权）？\n'
            : '安装只读内容技能（不启用）？\n') + summary,
          !!request.trusted
        )
        this.store.install(projectId, skill, !!request.trusted)
        return
      }
      case 'install-approved':
      case 'enable-skill':
      case 'remove-skill': {
        const skill = this.store.skill(projectId, request)
        const label =
          request.action === 'remove-skill'
            ? '移除'
            : request.action === 'install-approved'
              ? '安装已批准的'
              : request.enabled
                ? '启用'
                : '停用'
        await authorize(
          label +
            '技能 ' +
            safePreview(skill.name) +
            '@' +
            skill.version +
            '？\n' +
            skill.contentHash,
          false
        )
        if (request.action === 'install-approved') this.store.installApproved(projectId, skill)
        else
          this.store.changeSkill(
            projectId,
            skill,
            request.action === 'remove-skill' ? 'remove' : request.enabled
          )
        return
      }
      case 'add-server': {
        const url = endpointOf(request.url)
        if (origin === 'external' && request.token) fail('PI_SECRET_UNAVAILABLE')
        await authorize(
          '添加 MCP 服务 ' +
            safePreview(request.name) +
            '？\n' +
            url.href +
            '\n不会立即连接或启用。',
          false
        )
        let secret: string | undefined
        if (request.token) {
          try {
            secret = this.options.seal?.(request.token)
          } catch {
            fail('PI_SECRET_UNAVAILABLE')
          }
          if (!secret || secret === request.token) fail('PI_SECRET_UNAVAILABLE')
          if (url.href.includes(request.token) || request.name.includes(request.token))
            fail('PI_ENDPOINT_INVALID')
        }
        this.store.addServer(projectId, {
          serverId: randomUUID(),
          name: request.name,
          transport: 'http',
          endpoint: url.href,
          secret,
          enabled: false,
          tools: []
        })
        return
      }
      case 'add-local-server': {
        const selected = await this.options.chooseLocal?.()
        check()
        if (!selected) fail('PI_CONFIRM_REQUIRED')
        const { hash } = localFile(selected)
        await authorize(
          '注册本机独立 MCP 脚本 ' +
            safePreview(request.name) +
            '？\n' +
            safePreview(selected) +
            '\n' +
            hash +
            '\n测试和调用时会运行此代码。限制文件、子进程和原生插件，但不是安全沙箱，脚本可联网。仅允许你信任的来源。'
        )
        this.store.addServer(projectId, {
          serverId: randomUUID(),
          name: request.name,
          transport: 'stdio',
          endpoint: selected,
          localHash: hash,
          enabled: false,
          tools: []
        })
        return
      }
      case 'test-server':
      case 'enable-server':
      case 'remove-server': {
        const server = this.store.server(projectId, request.serverId)
        const display = safePreview(server.name) + '\n' + safePreview(server.endpoint)
        if (request.action === 'test-server') {
          await authorize(
            '连接并读取 MCP 工具清单？\n' +
              display +
              (server.transport === 'stdio' ? '\n会运行已固定版本的本机脚本；脚本可联网。' : '')
          )
          try {
            const tools = await withMcp(
              {
                scope,
                server,
                token: this.token(server),
                signal: new AbortController().signal,
                check
              },
              async (list) => list
            )
            check()
            this.store.changeServer(projectId, server.serverId, tools)
          } catch (error) {
            if (this.epochs.get(projectId) === epoch) {
              this.store.changeServer(projectId, server.serverId, [])
              this.invalidate(projectId)
            }
            throw error
          }
        } else {
          await authorize(
            (request.action === 'remove-server' ? '移除' : request.enabled ? '启用' : '停用') +
              ' MCP 服务？\n' +
              display,
            false
          )
          this.store.changeServer(
            projectId,
            server.serverId,
            request.action === 'remove-server' ? 'remove' : request.enabled
          )
        }
        return
      }
      case 'grant': {
        const { skills, tools } = this.resolve(scope, request.binding)
        const trusted = request.binding.autoInstall
          ? this.store
              .skills(projectId)
              .filter((s) => s.enabled && s.trusted)
              .map(ref)
          : []
        await authorize(
          '替换当前节点的能力授权？其他节点不能使用此授权。\n' +
            '技能：' +
            (skills.map((s) => safePreview(s.name) + '@' + s.version).join('、') || '无') +
            '\n工具：' +
            (tools
              .map(({ server, tool }) => safePreview(server.name) + ' / ' + tool.name)
              .join('、') || '无') +
            '\n允许自主安装：' +
            (request.binding.autoInstall
              ? '仅限以下可信版本，安装不等于使用。\n' +
                (trusted.map((t) => t.id + '@' + t.version).join('、') || '暂无候选')
              : '否') +
            '\n每次外部工具调用仍需单独确认。重新授权后，先前结果未知的调用可再次提交，请先核对。'
        )
        this.store.replaceGrant(scope, request.binding, trusted)
        return
      }
      case 'revoke':
        await authorize('撤销当前节点的全部能力授权？', false)
        this.store.revoke(scope)
    }
  }

  async openNodeTools(run: PiRunScope, binding: PiCapabilityBinding): Promise<PiNodeTools> {
    const scope = scopeOf(run)
    const { projectId } = scope
    return observe(scope, 'open', async () => {
      const parsed = PiCapabilityBindingSchema.safeParse(binding)
      if (!parsed.success || !run.runId || run.runId.length > 256) fail('PI_INVALID_INPUT')
      this.active(scope)
      assertNotCancelled(run.signal)
      const grant = this.store.grant(scope)
      if (!grant || digest(parsed.data) !== digest(grant.binding)) fail('PI_NOT_GRANTED')
      const { skills, tools } = this.resolve(scope, grant.binding)
      const controller = new AbortController()
      const lease = { scope, controller, revision: grant.revision }
      const signal = AbortSignal.any([controller.signal, run.signal])
      const assertActive = (): void => {
        this.active(scope)
        if (this.store.grant(scope)?.revision !== grant.revision) fail('PI_NOT_GRANTED')
        assertNotCancelled(signal)
      }
      const instructions = skills
        .map(
          (s) =>
            '已授权只读技能 ' +
            s.id +
            '@' +
            s.version +
            ' ' +
            safePreview(s.name) +
            '\n按需使用 pi_read_resource 读取以下文件：' +
            safePreview(Object.keys(s.resources).join('、') || '无') +
            '\n' +
            s.instructions
        )
        .join('\n\n')
      if (Buffer.byteLength(instructions) > 65536) fail('PI_LIMIT')
      const exposed: PiTool[] = []
      const register = (
        name: string,
        description: string,
        inputSchema: Record<string, unknown>,
        handler: (args: Record<string, unknown>, signal: AbortSignal) => Promise<string>
      ): void => {
        if (exposed.some((t) => t.name === name)) fail('PI_INVALID_INPUT')
        exposed.push({
          name,
          description,
          inputSchema: structuredClone(inputSchema),
          execute: (args, subsignal) =>
            observe(scope, 'use', async () => {
              const active = AbortSignal.any([signal, subsignal])
              assertActive()
              assertNotCancelled(active)
              const result = await handler(checkedArguments(inputSchema, args), active)
              assertActive()
              assertNotCancelled(active)
              return result
            })
        })
      }
      if (skills.some((s) => Object.keys(s.resources).length))
        register(
          'pi_read_resource',
          '只读访问本节点已授权技能的指定文本参考文件；path 必须完全匹配资源清单。',
          textArgs('id', 'version', 'path'),
          async (args) => {
            const pin = grant.binding.skills.find(
              (s) => s.id === args.id && s.version === args.version
            )
            if (!pin || typeof args.path !== 'string') fail('PI_NOT_GRANTED')
            const skill = this.store.skill(projectId, pin)
            if (
              !skill.enabled ||
              !skill.installed ||
              skill.contentHash !== pin.contentHash ||
              !Object.hasOwn(skill.resources, args.path)
            )
              fail('PI_NOT_GRANTED')
            return skill.resources[args.path]
          }
        )
      if (grant.binding.autoInstall) {
        register(
          'pi_list_skills',
          '只列出本节点获准自主安装的可信技能版本。',
          textArgs(),
          async () =>
            JSON.stringify(
              grant.trusted.map((pin) => {
                const skill = this.trusted(projectId, pin)
                return {
                  ...pin,
                  name: skill.name,
                  description: skill.description.slice(0, 160),
                  installed: skill.installed
                }
              })
            )
        )
        register(
          'pi_install_skill',
          '仅安装获批准的固定版本，不授予使用权；需用户在节点单独绑定。',
          textArgs('id', 'version'),
          async (args) => {
            const pin = grant.trusted.find((s) => s.id === args.id && s.version === args.version)
            if (!pin) fail('PI_NOT_GRANTED')
            this.trusted(projectId, pin)
            this.store.installApproved(projectId, pin)
            return JSON.stringify({ ...pin, installed: true, requiresBinding: true })
          }
        )
      }
      for (const { server, tool } of tools) {
        const name =
          'mcp_' +
          tool.contentHash.slice(7, 19) +
          '_' +
          tool.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 47)
        register(name, tool.description, tool.inputSchema, (args, sig) =>
          this.execute(
            { ...scope, runId: run.runId, signal: sig },
            grant,
            server,
            tool,
            args,
            assertActive
          )
        )
      }
      this.runs.add(lease)
      const release = (): void => {
        this.runs.delete(lease)
        controller.abort()
      }
      run.signal.addEventListener('abort', release, { once: true })
      return {
        instructions,
        tools: exposed,
        assertActive,
        close: async () => {
          run.signal.removeEventListener('abort', release)
          release()
        }
      }
    })
  }
  private trusted(projectId: string, pin: SkillRef): SavedSkill {
    const skill = this.store.skill(projectId, pin)
    if (!skill.trusted || !skill.enabled || skill.contentHash !== pin.contentHash)
      fail('PI_NOT_GRANTED')
    return skill
  }
  private async execute(
    run: PiRunScope,
    grant: Grant,
    server: SavedServer,
    tool: SavedTool,
    args: Record<string, unknown>,
    assertActive: () => void
  ): Promise<string> {
    const { projectId, signal, runId } = run
    const key = digest([grant.revision, tool.contentHash, args])
    const check = (): void => {
      assertActive()
      assertNotCancelled(signal)
    }
    this.store.assertCallable(projectId, key, runId)
    await this.consent(
      run,
      '允许本次 MCP 工具调用？工具可能联网、写入外部数据或产生费用。\n' +
        safePreview(server.name) +
        ' / ' +
        tool.name +
        '\n' +
        safePreview(server.transport === 'http' ? server.endpoint : basename(server.endpoint)) +
        '\n参数：' +
        safePreview(JSON.stringify(args)),
      signal
    )
    check()
    this.store.assertCallable(projectId, key, runId)
    const current = this.store.server(projectId, server.serverId)
    if (!current.enabled || digest(current) !== digest(server)) fail('PI_REVISION_MISMATCH')
    return withMcp(
      { scope: run, server, token: this.token(server), signal, check },
      async (list, call) => {
        if (digest(list) !== digest(server.tools)) {
          this.store.changeServer(projectId, server.serverId, list)
          this.invalidate(projectId)
          fail('PI_REVISION_MISMATCH')
        }
        check()
        this.store.claim(projectId, key, runId)
        const result = await call(tool, args)
        check()
        this.store.complete(projectId, key, runId)
        return result
      }
    )
  }
}
