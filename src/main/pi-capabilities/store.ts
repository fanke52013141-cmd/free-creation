import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { SkillPackage } from '../../shared/agent-flow/runtime-contracts'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import {
  PiCapabilityBindingSchema,
  type PiCapabilityBinding,
  type PiCapabilityCatalog,
  type PiCapabilityScope
} from '../../shared/pi-capabilities'
import { digest, fail } from './errors'

type Id = { id: string; version: string }
export type SkillRef = PiCapabilityBinding['skills'][number]
export interface SavedSkill extends SkillPackage {
  contentHash: string
  enabled: boolean
  installed: boolean
  trusted: boolean
}
export interface SavedTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  contentHash: string
}
export interface SavedServer {
  serverId: string
  name: string
  transport: 'http' | 'stdio'
  endpoint: string
  localHash?: string
  secret?: string
  enabled: boolean
  tools: SavedTool[]
}
export interface Grant {
  revision: string
  binding: PiCapabilityBinding
  trusted: SkillRef[]
}
interface SkillRow {
  id: string
  version: string
  content_hash: string
  package_json: string
  enabled: number
  installed: number
  trusted: number
}
type GrantRow = { revision: string; binding_json: string; trusted_json: string }
interface ServerRow {
  server_id: string
  name: string
  transport: 'http' | 'stdio'
  endpoint: string
  local_hash: string | null
  secret: string | null
  enabled: number
  tools_json: string
}
const keys = (scope: PiCapabilityScope): string[] => [scope.projectId, scope.nodeId, scope.kind]
function readSkill(row: SkillRow): SavedSkill {
  const skill = JSON.parse(row.package_json) as SkillPackage
  if (skill.id !== row.id || skill.version !== row.version || digest(skill) !== row.content_hash)
    fail('PI_REVISION_MISMATCH')
  return {
    ...skill,
    contentHash: row.content_hash,
    enabled: !!row.enabled,
    installed: !!row.installed,
    trusted: !!row.trusted
  }
}
function readServer(row: ServerRow): SavedServer {
  const tools = JSON.parse(row.tools_json) as SavedTool[]
  return {
    serverId: row.server_id,
    name: row.name,
    transport: row.transport,
    endpoint: row.endpoint,
    ...(row.local_hash ? { localHash: row.local_hash } : {}),
    ...(row.secret ? { secret: row.secret } : {}),
    enabled: !!row.enabled,
    tools
  }
}
function readGrant(row: GrantRow): Grant {
  return {
    revision: row.revision,
    binding: PiCapabilityBindingSchema.parse(JSON.parse(row.binding_json)),
    trusted: JSON.parse(row.trusted_json) as SkillRef[]
  }
}

/** Local device only. Project files/templates do not transport these rows. */
export class PiCapabilityStore {
  constructor(private readonly db: Database.Database) {}
  skills(projectId: string): SavedSkill[] {
    return (
      this.db
        .prepare('SELECT * FROM pi_skills WHERE project_id=? ORDER BY id, version')
        .all(projectId) as SkillRow[]
    ).map(readSkill)
  }
  skill(projectId: string, ref: Id): SavedSkill {
    const row = this.db
      .prepare('SELECT * FROM pi_skills WHERE project_id=? AND id=? AND version=?')
      .get(projectId, ref.id, ref.version) as SkillRow | undefined
    if (!row) fail('PI_CAPABILITY_MISSING')
    return readSkill(row)
  }
  install(projectId: string, skill: SkillPackage, trusted: boolean): void {
    this.db
      .transaction(() => {
        const hash = digest(skill)
        const old = this.db
          .prepare('SELECT * FROM pi_skills WHERE project_id=? AND id=? AND version=?')
          .get(projectId, skill.id, skill.version) as SkillRow | undefined
        if (old && readSkill(old).contentHash !== hash) fail('PI_REVISION_MISMATCH')
        if (!old && this.skills(projectId).length >= 64) fail('PI_LIMIT')
        this.db
          .prepare(
            `INSERT INTO pi_skills (project_id,id,version,content_hash,package_json,installed,enabled,trusted)
        VALUES(?,?,?,?,?,?,0,?)
        ON CONFLICT(project_id,id,version) DO UPDATE SET installed=max(installed,excluded.installed),trusted=max(trusted,excluded.trusted)`
          )
          .run(
            projectId,
            skill.id,
            skill.version,
            hash,
            canonicalFlowJson(skill),
            Number(!trusted),
            Number(trusted)
          )
      })
      .immediate()
  }
  installApproved(projectId: string, ref: SkillRef): SavedSkill {
    const current = this.skill(projectId, ref)
    if (!current.trusted || current.contentHash !== ref.contentHash) fail('PI_NOT_GRANTED')
    if (
      !this.db
        .prepare(
          'UPDATE pi_skills SET installed=1 WHERE project_id=? AND id=? AND version=? AND content_hash=? AND trusted=1'
        )
        .run(projectId, ref.id, ref.version, ref.contentHash).changes
    )
      fail('PI_NOT_GRANTED')
    return { ...current, installed: true }
  }
  changeSkill(projectId: string, ref: Id, enabled: boolean | 'remove'): void {
    const skill = this.skill(projectId, ref)
    if (enabled === true && !skill.installed && !skill.trusted) fail('PI_DISABLED')
    this.db
      .transaction(() => {
        if (enabled === 'remove')
          this.db
            .prepare('DELETE FROM pi_skills WHERE project_id=? AND id=? AND version=?')
            .run(projectId, ref.id, ref.version)
        else
          this.db
            .prepare('UPDATE pi_skills SET enabled=? WHERE project_id=? AND id=? AND version=?')
            .run(Number(enabled), projectId, ref.id, ref.version)
        if (enabled !== true) {
          this.removeGrants(projectId, (g) =>
            [...g.binding.skills, ...g.trusted].some(
              (s) => s.id === ref.id && s.version === ref.version
            )
          )
          this.db.prepare(`DELETE FROM flow_pi_skill_grants WHERE project_id=?
            AND EXISTS (SELECT 1 FROM json_each(pins_json) AS pin
              WHERE json_extract(pin.value,'$.id')=? AND json_extract(pin.value,'$.version')=?)`)
            .run(projectId, ref.id, ref.version)
        }
      })
      .immediate()
  }
  servers(projectId: string): SavedServer[] {
    return (
      this.db
        .prepare('SELECT * FROM pi_servers WHERE project_id=? ORDER BY name, server_id')
        .all(projectId) as ServerRow[]
    ).map(readServer)
  }
  server(projectId: string, serverId: string): SavedServer {
    const row = this.db
      .prepare('SELECT * FROM pi_servers WHERE project_id=? AND server_id=?')
      .get(projectId, serverId) as ServerRow | undefined
    if (!row) fail('PI_CAPABILITY_MISSING')
    return readServer(row)
  }
  addServer(projectId: string, server: SavedServer): void {
    if (this.servers(projectId).length >= 16) fail('PI_LIMIT')
    this.db
      .prepare(
        `INSERT INTO pi_servers (project_id,server_id,name,transport,endpoint,local_hash,secret,enabled,tools_json)
      VALUES(?,?,?,?,?,?,?,0,'[]')`
      )
      .run(
        projectId,
        server.serverId,
        server.name,
        server.transport,
        server.endpoint,
        server.localHash ?? null,
        server.secret ?? null
      )
  }
  changeServer(
    projectId: string,
    serverId: string,
    change: boolean | 'remove' | SavedTool[]
  ): void {
    const server = this.server(projectId, serverId)
    if (change === true && !server.tools.length) fail('PI_TEST_REQUIRED')
    this.db
      .transaction(() => {
        if (change === 'remove')
          this.db
            .prepare('DELETE FROM pi_servers WHERE project_id=? AND server_id=?')
            .run(projectId, serverId)
        else if (Array.isArray(change)) {
          if (digest(change) === digest(server.tools)) return
          this.db
            .prepare(
              'UPDATE pi_servers SET enabled=0, tools_json=? WHERE project_id=? AND server_id=?'
            )
            .run(canonicalFlowJson(change), projectId, serverId)
        } else
          this.db
            .prepare('UPDATE pi_servers SET enabled=? WHERE project_id=? AND server_id=?')
            .run(Number(change), projectId, serverId)
        if (change !== true)
          this.removeGrants(projectId, (g) => g.binding.tools.some((t) => t.serverId === serverId))
      })
      .immediate()
  }
  grant(scope: PiCapabilityScope): Grant | undefined {
    const row = this.db
      .prepare('SELECT * FROM pi_grants WHERE project_id=? AND node_id=? AND kind=?')
      .get(...keys(scope)) as GrantRow | undefined
    return row && readGrant(row)
  }
  replaceGrant(scope: PiCapabilityScope, binding: PiCapabilityBinding, trusted: SkillRef[]): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO pi_grants(project_id,node_id,kind,revision,binding_json,trusted_json) VALUES(?,?,?,?,?,?)'
      )
      .run(...keys(scope), randomUUID(), canonicalFlowJson(binding), canonicalFlowJson(trusted))
  }
  revoke(scope: PiCapabilityScope): void {
    this.db
      .prepare('DELETE FROM pi_grants WHERE project_id=? AND node_id=? AND kind=?')
      .run(...keys(scope))
  }
  private removeGrants(projectId: string, match: (grant: Grant) => boolean): void {
    const rows = this.db
      .prepare('SELECT * FROM pi_grants WHERE project_id=?')
      .all(projectId) as GrantRow[]
    for (const row of rows)
      if (match(readGrant(row)))
        this.db
          .prepare('DELETE FROM pi_grants WHERE project_id=? AND revision=?')
          .run(projectId, row.revision)
  }
  catalog(scope: PiCapabilityScope): PiCapabilityCatalog {
    const { projectId } = scope
    return {
      skills: this.skills(projectId).map(
        ({
          id,
          version,
          name,
          description,
          contentHash,
          enabled,
          trusted,
          installed,
          resources
        }) => ({
          id,
          version,
          name,
          description,
          contentHash,
          enabled,
          trusted,
          installed,
          resources: Object.keys(resources)
        })
      ),
      servers: this.servers(projectId).map(
        ({ serverId, name, transport, endpoint, enabled, tools }) => ({
          serverId,
          name,
          transport,
          endpoint:
            transport === 'http' ? new URL(endpoint).origin : endpoint.split(/[\\/]/).at(-1)!,
          enabled,
          tools: tools.map(({ name, description, contentHash }) => ({
            name,
            description,
            contentHash
          }))
        })
      ),
      binding: this.grant(scope)?.binding ?? { skills: [], tools: [] }
    }
  }
  /** A crash between dispatch and receipt leaves unknown. Re-authorize explicitly to retry. */
  assertCallable(projectId: string, key: string, runId: string): void {
    const exists = this.db.prepare('SELECT 1 FROM pi_tool_calls WHERE project_id=? AND call_key=?')
    if (exists.get(projectId, key)) fail('PI_MCP_RESULT_UNKNOWN')
    if (exists.get(projectId, digest([key, runId]))) fail('PI_ALREADY_CALLED')
  }
  claim(projectId: string, key: string, runId: string): void {
    this.db
      .transaction(() => {
        this.assertCallable(projectId, key, runId)
        this.db
          .prepare(
            "INSERT INTO pi_tool_calls(project_id,call_key,status,created_at) VALUES(?,?,'unknown',?)"
          )
          .run(projectId, key, Date.now())
      })
      .immediate()
  }
  complete(projectId: string, key: string, runId: string): void {
    this.db
      .prepare(
        "UPDATE pi_tool_calls SET status='done',call_key=? WHERE project_id=? AND call_key=? AND status='unknown'"
      )
      .run(digest([key, runId]), projectId, key)
  }
}
