/**
 * 授权存储：与项目数据分离的 `<dataDir>/security/` 目录。
 *
 * - license-current.json：当前生效授权（信封）+ 签发人证书信封；
 * - license-state.json：历史最大授权序号、上次已接受系统 UTC、已应用策略序号
 *   与撤销名单（识别普通回拨与旧文件覆盖）；
 * - pending-request.json：导出申请后暂存的请求摘要（激活成功后删除）。
 *
 * 全部写入走「同卷临时文件 + 原子替换」；进程内单写者队列避免并发交错。
 * 商业发行使用独立的 commercial-license.json，一次替换授权、状态与暂存申请；
 * 该渠道没有历史开发 split-file 回退。
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  canonicalBytes,
  compareCommercialRevocationPolicyV2,
  verifyCommercialRevocationPolicyV2,
  type CommercialRevocationStreamV2,
  type Envelope,
  type TrustedRoot,
  type VerifiedCommercialRevocationPolicyV2
} from '@free-creation/license-protocol'
import { LicenseError } from './errors.ts'

export interface StoredLicenseFile {
  version: 1
  license: Envelope
  /** 签发人证书信封（由根签名）。缺少时授权无法验证。 */
  issuerCert: Envelope
  storedAtUtcSec: number
}

interface CommercialPolicyReceipt {
  sequence: number
  policySha256: string
  signedPolicyText: string
}

export interface LicenseStateFile {
  version: 1
  maxSequenceSeen: number
  /** 上一次判定 active 时已接受的系统 UTC 秒；识别普通时钟回拨。 */
  lastAcceptedUtcSec: number | null
  appliedPolicySequence: number
  revokedLicenseIds: string[]
  revokedIssuerCertIds: string[]
  /** Optional only for compatibility with L2 commercial test records. */
  commercialRevocationV2?: Partial<Record<CommercialRevocationStreamV2, CommercialPolicyReceipt>>
  commercialLicenseSha256?: string
  updatedAtUtcSec: number
}

export interface PendingRequestFile {
  version: 1
  requestId: string
  /** .csreq 规范 JSON 文本，用于挑战摘要比对。 */
  requestText: string
  /** requestText 规范字节的 SHA-256（十六进制）。 */
  requestSha256: string
  deviceSummary: string
  createdAtUtcSec: number
}

interface CommercialLicenseFile {
  version: 1
  storedLicense: StoredLicenseFile | null
  state: LicenseStateFile
  pending: PendingRequestFile | null
}

function freshState(nowSec: number): LicenseStateFile {
  return {
    version: 1,
    maxSequenceSeen: 0,
    lastAcceptedUtcSec: null,
    appliedPolicySequence: 0,
    revokedLicenseIds: [],
    revokedIssuerCertIds: [],
    updatedAtUtcSec: nowSec
  }
}

const COMMERCIAL_POLICY_STREAMS = ['license-revocations', 'issuer-revocations'] as const
const HASH = /^[a-f0-9]{64}$/

function revokedIdsOf(state: LicenseStateFile, stream: CommercialRevocationStreamV2): string[] {
  return stream === 'license-revocations' ? state.revokedLicenseIds : state.revokedIssuerCertIds
}

function commercialLicenseArtifactHash(file: StoredLicenseFile): string {
  return createHash('sha256').update(canonicalBytes({ license: file.license, issuerCert: file.issuerCert })).digest('hex')
}

export class LicenseStore {
  private readonly licensePath: string
  private readonly statePath: string
  private readonly pendingPath: string
  private readonly commercialPath: string
  private writeQueue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly dir: string,
    private readonly commercial = false,
    private readonly commercialRoot?: TrustedRoot
  ) {
    this.licensePath = join(dir, 'license-current.json')
    this.statePath = join(dir, 'license-state.json')
    this.pendingPath = join(dir, 'pending-request.json')
    this.commercialPath = join(dir, 'commercial-license.json')
  }

  private async writeAtomic(path: string, text: string, stillCurrent?: () => boolean): Promise<void> {
    await mkdir(this.dir, { recursive: true })
    const tmpPath = join(this.dir, `.tmp-${randomUUID()}`)
    if (stillCurrent && !stillCurrent()) throw new LicenseError('LICENSE_REQUIRED', '窗口已失效')
    // An exclusive open must succeed before we own a temporary file. Never clean up a name collision.
    const file = await open(tmpPath, 'wx', 0o600)
    try {
      try {
        await file.writeFile(text)
      } finally {
        await file.close()
      }
      // Never commit a queued selection after its original business window has gone away.
      if (stillCurrent && !stillCurrent()) throw new LicenseError('LICENSE_REQUIRED', '窗口已失效')
      await rename(tmpPath, path)
    } catch (error) {
      // Preserve the original error and prior authoritative record, even when cleanup is denied.
      await rm(tmpPath, { force: true }).catch(() => undefined)
      throw error
    }
  }

  /** 进程内单写者：所有读改写串行执行，避免交错丢失更新。 */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(task, task)
    this.writeQueue = run.catch(() => undefined)
    return run
  }

  private async readCommercial(nowSec: number): Promise<CommercialLicenseFile> {
    if (!existsSync(this.commercialPath)) {
      if ([this.licensePath, this.statePath, this.pendingPath].some(existsSync)) {
        throw new LicenseError(
          'LICENSE_COMMERCIAL_STORAGE_FORMAT_UNSUPPORTED',
          '检测到旧版商业授权测试记录，请联系签发方；未自动导入或删除文件'
        )
      }
      return { version: 1, storedLicense: null, state: freshState(nowSec), pending: null }
    }
    let doc: CommercialLicenseFile
    try {
      doc = JSON.parse(await readFile(this.commercialPath, 'utf8')) as CommercialLicenseFile
    } catch {
      throw new LicenseError('LICENSE_COMMERCIAL_STORAGE_INVALID', '无法读取本地商业授权记录')
    }
    if (
      !doc || doc.version !== 1 ||
      !doc.state || doc.state.version !== 1 ||
      !Number.isSafeInteger(doc.state.maxSequenceSeen) || doc.state.maxSequenceSeen < 0 ||
      !Number.isSafeInteger(doc.state.appliedPolicySequence) || doc.state.appliedPolicySequence < 0 ||
      (doc.state.lastAcceptedUtcSec !== null && !Number.isSafeInteger(doc.state.lastAcceptedUtcSec)) ||
      !Array.isArray(doc.state.revokedLicenseIds) ||
      !Array.isArray(doc.state.revokedIssuerCertIds) ||
      (doc.storedLicense !== null && (
        !doc.storedLicense || doc.storedLicense.version !== 1 ||
        !doc.storedLicense.license || !doc.storedLicense.issuerCert
      )) ||
      (doc.pending !== null && (!doc.pending || doc.pending.version !== 1))
    ) {
      throw new LicenseError('LICENSE_COMMERCIAL_STORAGE_INVALID', '本地商业授权记录格式错误')
    }
    try {
      this.verifyCommercialRevocationState(doc.state)
      const licenseHash = doc.state.commercialLicenseSha256
      if (licenseHash !== undefined && (
        !HASH.test(licenseHash) || !doc.storedLicense ||
        commercialLicenseArtifactHash(doc.storedLicense) !== licenseHash
      )) throw new Error('license high-water binding')
    } catch {
      throw new LicenseError('LICENSE_COMMERCIAL_STORAGE_INVALID', '本地商业授权或撤销记录无法验证')
    }
    return doc
  }

  private verifyCommercialRevocationState(state: LicenseStateFile): void {
    if (!state.revokedLicenseIds.every((id) => typeof id === 'string') ||
        !state.revokedIssuerCertIds.every((id) => typeof id === 'string')) {
      throw new Error('invalid revocation ids')
    }
    const watermarks = state.commercialRevocationV2
    if (watermarks === undefined) return
    if (!watermarks || typeof watermarks !== 'object' || Array.isArray(watermarks) ||
        Object.keys(watermarks).some((k) => k !== 'license-revocations' && k !== 'issuer-revocations') ||
        !this.commercialRoot) {
      throw new Error('invalid commercial revocation state')
    }
    for (const stream of COMMERCIAL_POLICY_STREAMS) {
      const saved = watermarks[stream]
      if (saved === undefined) continue
      if (!saved || !Number.isSafeInteger(saved.sequence) || saved.sequence < 1 ||
          typeof saved.policySha256 !== 'string' || !HASH.test(saved.policySha256) ||
          typeof saved.signedPolicyText !== 'string') throw new Error('invalid policy high-water')
      const verified = verifyCommercialRevocationPolicyV2(saved.signedPolicyText, this.commercialRoot)
      const ids = revokedIdsOf(state, stream)
      if (verified.payload.stream !== stream || verified.policySha256 !== saved.policySha256 ||
          verified.payload.sequence !== saved.sequence || verified.payload.revokedIds.length !== ids.length ||
          !verified.payload.revokedIds.every((id, index) => ids[index] === id)) {
        throw new Error('unverified commercial revocation projection')
      }
    }
  }

  private async writeCommercial(doc: CommercialLicenseFile, stillCurrent?: () => boolean): Promise<void> {
    try {
      await this.writeAtomic(this.commercialPath, JSON.stringify(doc, null, 2), stillCurrent)
    } catch {
      throw new LicenseError('ACTIVATION_STORE_FAILED', '无法保存本地商业授权记录，已保留旧记录')
    }
  }

  /** One authoritative commit for the paid license, its high-water state and pending request. */
  async activateCommercial(
    file: StoredLicenseFile,
    nowSec: number,
    verifiedSequence: number,
    validateCurrent: (state: LicenseStateFile) => void
  ): Promise<void> {
    if (!this.commercial) throw new Error('commercial activation requires commercial storage')
    await this.enqueue(async () => {
      const current = await this.readCommercial(nowSec)
      validateCurrent(current.state)
      const candidateHash = commercialLicenseArtifactHash(file)
      if (verifiedSequence === current.state.maxSequenceSeen && current.state.maxSequenceSeen > 0) {
        const previousHash = current.state.commercialLicenseSha256 ??
          (current.storedLicense ? commercialLicenseArtifactHash(current.storedLicense) : null)
        if (candidateHash !== previousHash) {
          throw new LicenseError('LICENSE_SEQUENCE_CONFLICT', '相同授权序号不能替换为不同许可文件')
        }
        return // Identical signed receipt: no timestamp or pending-state mutation.
      }
      await this.writeCommercial({
        version: 1,
        storedLicense: file,
        pending: null,
        state: {
          ...current.state,
          maxSequenceSeen: Math.max(current.state.maxSequenceSeen, verifiedSequence),
          commercialLicenseSha256: candidateHash,
          lastAcceptedUtcSec: nowSec,
          updatedAtUtcSec: nowSec
        }
      })
    })
  }

  async advanceCommercialRevocation(
    nowSec: number,
    next: VerifiedCommercialRevocationPolicyV2,
    stillCurrent?: () => boolean
  ): Promise<ReturnType<typeof compareCommercialRevocationPolicyV2>> {
    if (!this.commercial) throw new Error('commercial revocation requires commercial storage')
    return this.enqueue(async () => {
      const current = await this.readCommercial(nowSec)
      const stream = next.payload.stream
      const saved = current.state.commercialRevocationV2?.[stream]
      const ids = revokedIdsOf(current.state, stream)
      const outcome = compareCommercialRevocationPolicyV2(saved ? {
        stream, sequence: saved.sequence, policySha256: saved.policySha256, revokedIds: ids
      } : undefined, next)
      if (outcome !== 'apply') return outcome
      // A pre-v2 commercial test file could already contain v1 deny entries. They cannot reappear as allowed.
      if (!saved) {
        const incoming = new Set(next.payload.revokedIds)
        if (!ids.every((id) => incoming.has(id.toLowerCase()))) return 'not-cumulative'
      }
      const state: LicenseStateFile = {
        ...current.state,
        updatedAtUtcSec: nowSec,
        commercialRevocationV2: {
          ...current.state.commercialRevocationV2,
          [stream]: {
            sequence: next.payload.sequence,
            policySha256: next.policySha256,
            signedPolicyText: next.policyText
          }
        }
      }
      if (stream === 'license-revocations') state.revokedLicenseIds = [...next.payload.revokedIds]
      else state.revokedIssuerCertIds = [...next.payload.revokedIds]
      this.verifyCommercialRevocationState(state)
      await this.writeCommercial({ ...current, state }, stillCurrent)
      return 'apply'
    })
  }

  async readStoredLicense(): Promise<StoredLicenseFile | null> {
    if (this.commercial) return (await this.readCommercial(0)).storedLicense
    if (!existsSync(this.licensePath)) return null
    const raw = await readFile(this.licensePath, 'utf8')
    const parsed = JSON.parse(raw) as StoredLicenseFile
    if (parsed.version !== 1 || !parsed.license || !parsed.issuerCert) {
      throw new Error('license-current.json 结构非法')
    }
    return parsed
  }

  async writeStoredLicense(file: StoredLicenseFile): Promise<void> {
    if (this.commercial) throw new Error('commercial licenses need an atomic activation')
    await this.enqueue(() => this.writeAtomic(this.licensePath, JSON.stringify(file, null, 2)))
  }

  async readState(nowSec: number): Promise<LicenseStateFile> {
    if (this.commercial) return (await this.readCommercial(nowSec)).state
    if (!existsSync(this.statePath)) return freshState(nowSec)
    const raw = await readFile(this.statePath, 'utf8')
    const parsed = JSON.parse(raw) as LicenseStateFile
    if (parsed.version !== 1) return freshState(nowSec)
    return {
      ...freshState(nowSec),
      ...parsed,
      revokedLicenseIds: parsed.revokedLicenseIds ?? [],
      revokedIssuerCertIds: parsed.revokedIssuerCertIds ?? []
    }
  }

  async updateState(
    nowSec: number,
    mutate: (state: LicenseStateFile) => LicenseStateFile
  ): Promise<LicenseStateFile> {
    return this.enqueue(async () => {
      if (this.commercial) {
        const current = await this.readCommercial(nowSec)
        const state = { ...mutate({ ...current.state }), updatedAtUtcSec: nowSec }
        await this.writeCommercial({ ...current, state })
        return state
      }
      const current = await this.readState(nowSec)
      const next = mutate({ ...current })
      next.updatedAtUtcSec = nowSec
      await this.writeAtomic(this.statePath, JSON.stringify(next, null, 2))
      return next
    })
  }

  async readPendingRequest(): Promise<PendingRequestFile | null> {
    if (this.commercial) return (await this.readCommercial(0)).pending
    if (!existsSync(this.pendingPath)) return null
    const raw = await readFile(this.pendingPath, 'utf8')
    return JSON.parse(raw) as PendingRequestFile
  }

  async writePendingRequest(file: PendingRequestFile): Promise<void> {
    await this.enqueue(async () => {
      if (this.commercial) {
        const current = await this.readCommercial(file.createdAtUtcSec)
        await this.writeCommercial({ ...current, pending: file })
      } else {
        await this.writeAtomic(this.pendingPath, JSON.stringify(file, null, 2))
      }
    })
  }

  async clearPendingRequest(): Promise<void> {
    if (this.commercial) throw new Error('commercial requests clear only in an atomic activation')
    await this.enqueue(() => rm(this.pendingPath, { force: true }))
  }
}
