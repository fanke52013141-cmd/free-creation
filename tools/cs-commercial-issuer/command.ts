import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  canonicalBytes,
  decodeBase64Url,
  parseStrictJson,
  signingInput
} from '../../packages/license-protocol/src/canonical.ts'
import {
  Base64UrlSchema,
  FILE_SIZE_LIMITS,
  Hex64Schema,
  KidSchema,
  LicensePayloadSchema,
  UtcSecondsSchema,
  UuidSchema,
  type TrustedRoot
} from '../../packages/license-protocol/src/types.ts'
import { DEVICE_REQUEST_V2_MAX_BYTES } from '../../packages/license-protocol/src/device-request-v2.ts'
import { COMMERCIAL_OFFLINE_RELEASE } from '../../build/commercial-offline-release.ts'
import { resolveBuildProfile } from '../../scripts/commercial-build-profile.ts'
import type {
  CommercialCommittedIssue as CommittedCommercialIssue,
  CommercialLedger,
  CommercialPreparedIssue as PreparedCommercialIssue
} from '../cs-issuer/commercial-ledger.ts'
import {
  requireAvailableCommercialIssuance,
  resolveCommercialIssuerTrustProfile,
  type CommercialIssuerTrustProfile
} from '../cs-issuer/commercial-trust-profile.ts'
import {
  absoluteFile,
  CommercialIssuerCliError,
  publishIssuerOutput,
  readIssuerInput,
  refuse,
  requireIssuerOutputPath,
  requireLedgerPath
} from './files.ts'

const profile = COMMERCIAL_OFFLINE_RELEASE.profile
const MAX_SIGNATURE_RECEIPT_BYTES = 8192
const OPAQUE_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/
const signVersion = { version: 1, profile, purpose: 'license' } as const
const termFlags = ['--actor-ref', '--order-ref', '--seat-ref'] as const
const commonFlags = ['--ledger', '--root-public'] as const
const flags = {
  approve: [...commonFlags, ...termFlags, '--approval-ref'],
  prepare: [...commonFlags, ...termFlags, '--request', '--issuer-cert', '--out'],
  finalize: [...commonFlags, '--actor-ref', '--signature-receipt', '--out'],
  export: [...commonFlags, '--intent-id', '--out']
} as const

export type { CommittedCommercialIssue, PreparedCommercialIssue }
type Actor = { actorRef: string; nowSec: number }
type Seat = { orderRef: string; seatRef: string }

/** Narrow seller-only boundary: share the actual transaction contract without importing it at runtime. */
export type CommercialIssueLedgerPort = Pick<
  CommercialLedger,
  'approvePurchase' | 'prepareInitialIssue' | 'commitSignature' | 'readIssuedBytes' | 'close'
>

export type CommercialIssuerDependencies = {
  approvedRootKid: string | null
  /** Internal callers can only request equal or higher assurance; not a CLI flag. */
  requestedTrustProfile?: CommercialIssuerTrustProfile
  openLedger: (
    path: string,
    root: TrustedRoot,
    trustProfile: CommercialIssuerTrustProfile
  ) => CommercialIssueLedgerPort
  nowSec?: () => number
  writeOutput?: typeof publishIssuerOutput
}

export type CommercialIssuerResult =
  | { state: 'approved'; replayed: boolean }
  | {
      state: 'prepared'
      intentId: string
      sequence: number
      assurance: PreparedCommercialIssue['assurance']
      output: 'written' | 'unchanged'
    }
  | (CommittedCommercialIssue & { output?: 'written' | 'unchanged' })
  | { state: 'exported'; intentId: string; output: 'written' | 'unchanged' }

type CommandName = keyof typeof flags
type Arguments = { command: CommandName; fields: Map<string, string> }

function readArguments(args: readonly string[]): Arguments {
  const [raw, ...options] = args
  if (!raw || !Object.hasOwn(flags, raw) || options.length % 2 !== 0) {
    return refuse('COMMERCIAL_ISSUER_ARGS_INVALID')
  }
  const command = raw as CommandName
  const allowed: readonly string[] = flags[command]
  const fields = new Map<string, string>()
  for (let n = 0; n < options.length; n += 2) {
    const [flag, value] = options.slice(n, n + 2)
    if (
      !allowed.includes(flag) ||
      fields.has(flag) ||
      !value ||
      value.length > 4096 ||
      value.startsWith('--') ||
      /[\0\r\n]/.test(value)
    ) {
      return refuse('COMMERCIAL_ISSUER_ARGS_INVALID')
    }
    fields.set(flag, value)
  }
  for (const flag of allowed) {
    if (flag !== '--issuer-cert' && !fields.has(flag))
      return refuse('COMMERCIAL_ISSUER_ARGS_INVALID')
  }
  return { command, fields }
}

function arg(input: Arguments, name: string): string {
  const value = input.fields.get(name)
  if (value === undefined) return refuse('COMMERCIAL_ISSUER_ARGS_INVALID')
  return value
}

function reference(input: Arguments, name: string): string {
  const value = arg(input, name)
  if (!OPAQUE_REF.test(value)) return refuse('COMMERCIAL_ISSUER_ARGS_INVALID')
  return value
}

function seat(input: Arguments): Seat {
  return { orderRef: reference(input, '--order-ref'), seatRef: reference(input, '--seat-ref') }
}

function actor(input: Arguments, nowSec: number): Actor {
  if (!UtcSecondsSchema.safeParse(nowSec).success) return refuse('COMMERCIAL_ISSUER_ARGS_INVALID')
  return { actorRef: reference(input, '--actor-ref'), nowSec }
}

export function productionTrust(rootPath: string, approvedRootKid: string | null): TrustedRoot {
  // Reuse the exact same public-root verification and reviewed pin as the customer build.
  // This only resolves immutable metadata; there is no invocation of a build here.
  const result = resolveBuildProfile(
    {
      CANVAS_BUILD_PROFILE: profile,
      CANVAS_COMMERCIAL_TRUSTED_ROOT_FILE: rootPath
    },
    { mode: profile, command: 'build', approvedRootKid }
  )
  if (!result.commercial) return refuse('COMMERCIAL_ISSUER_ARGS_INVALID')
  return result.trustedRoot
}

const signatureReceipt = z.strictObject({
  version: z.literal(signVersion.version),
  profile: z.literal(signVersion.profile),
  purpose: z.literal(signVersion.purpose),
  intentId: UuidSchema,
  payloadSha256: Hex64Schema,
  signerKid: KidSchema,
  signingMessageSha256: Hex64Schema,
  signature: Base64UrlSchema.length(86)
})

function readSignature(path: string): z.infer<typeof signatureReceipt> {
  const text = readIssuerInput(path, MAX_SIGNATURE_RECEIPT_BYTES)
  try {
    parseStrictJson(text)
    const data = signatureReceipt.parse(JSON.parse(text) as unknown)
    if (decodeBase64Url(data.signature).length !== 64)
      return refuse('COMMERCIAL_ISSUER_RECEIPT_INVALID')
    return data
  } catch {
    return refuse('COMMERCIAL_ISSUER_RECEIPT_INVALID')
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function jobBytes(job: PreparedCommercialIssue): Buffer {
  try {
    const message = decodeBase64Url(job.signingMessage)
    const prefix = signingInput('license', job.signerKid, Buffer.alloc(0))
    const payloadBytes = message.subarray(prefix.length)
    if (
      message.length <= prefix.length ||
      !message.subarray(0, prefix.length).equals(prefix) ||
      sha256(message) !== job.signingMessageSha256 ||
      sha256(payloadBytes) !== job.payloadSha256 ||
      !UuidSchema.safeParse(job.intentId).success ||
      !KidSchema.safeParse(job.signerKid).success ||
      !Hex64Schema.safeParse(job.payloadSha256).success
    ) {
      return refuse('COMMERCIAL_ISSUER_HANDOFF_INVALID')
    }
    const text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(payloadBytes)
    parseStrictJson(text)
    const payload = LicensePayloadSchema.parse(JSON.parse(text) as unknown)
    if (
      !canonicalBytes(payload).equals(payloadBytes) ||
      payload.licenseId !== job.intentId ||
      payload.sequence !== job.sequence ||
      payload.term !== 'permanent' ||
      payload.capabilities.length !== 1 ||
      payload.capabilities[0] !== 'app.run'
    ) {
      return refuse('COMMERCIAL_ISSUER_HANDOFF_INVALID')
    }
    return canonicalBytes({
      ...signVersion,
      intentId: job.intentId,
      sequence: job.sequence,
      payloadSha256: job.payloadSha256,
      signerKid: job.signerKid,
      signingMessage: job.signingMessage,
      signingMessageSha256: job.signingMessageSha256
    })
  } catch {
    return refuse('COMMERCIAL_ISSUER_HANDOFF_INVALID')
  }
}

function publishResult(
  publish: typeof publishIssuerOutput,
  path: string,
  bytes: Buffer
): 'written' | 'unchanged' {
  try {
    return publish(path, bytes)
  } catch (error) {
    if (error instanceof CommercialIssuerCliError) throw error
    return refuse('COMMERCIAL_ISSUER_OUTPUT_FAILED')
  }
}

function requireOutputPath(input: Arguments): string {
  const path = absoluteFile(arg(input, '--out'))
  if (input.command !== 'prepare' && !path.toLowerCase().endsWith('.cslicense')) {
    return refuse('COMMERCIAL_ISSUER_ARGS_INVALID')
  }
  if (input.command === 'prepare' && !path.toLowerCase().endsWith('.json')) {
    return refuse('COMMERCIAL_ISSUER_ARGS_INVALID')
  }
  return requireIssuerOutputPath(path)
}

export function runCommercialIssuer(
  argv: readonly string[],
  deps: CommercialIssuerDependencies
): CommercialIssuerResult {
  const input = readArguments(argv)
  const trustProfile = resolveCommercialIssuerTrustProfile(deps.requestedTrustProfile)
  if (input.command === 'prepare' || input.command === 'finalize') {
    // Deny an unavailable profile before inspecting any customer or operator files.
    requireAvailableCommercialIssuance(trustProfile)
  }
  const root = productionTrust(absoluteFile(arg(input, '--root-public')), deps.approvedRootKid)
  const ledgerPath = requireLedgerPath(arg(input, '--ledger'), input.command === 'approve')
  const publish = deps.writeOutput ?? publishIssuerOutput
  const nowSec = deps.nowSec?.() ?? Math.floor(Date.now() / 1000)

  switch (input.command) {
    case 'approve': {
      const context = {
        ...actor(input, nowSec),
        ...seat(input),
        approvalRef: reference(input, '--approval-ref')
      }
      const ledger = deps.openLedger(ledgerPath, root, trustProfile)
      try {
        return { state: 'approved', ...ledger.approvePurchase(context) }
      } finally {
        ledger.close()
      }
    }
    case 'prepare': {
      const outputPath = requireOutputPath(input)
      const requestText = readIssuerInput(
        absoluteFile(arg(input, '--request')),
        DEVICE_REQUEST_V2_MAX_BYTES
      )
      const issuerCert = input.fields.get('--issuer-cert')
      const context = {
        ...actor(input, nowSec),
        ...seat(input),
        requestText,
        ...(issuerCert === undefined
          ? {}
          : {
              issuerCertificateText: readIssuerInput(
                absoluteFile(issuerCert),
                FILE_SIZE_LIMITS.license
              )
            })
      }
      const ledger = deps.openLedger(ledgerPath, root, trustProfile)
      try {
        const job = ledger.prepareInitialIssue(context)
        if (job.state === 'committed') return job
        const output = publishResult(publish, outputPath, jobBytes(job))
        return {
          state: 'prepared',
          intentId: job.intentId,
          sequence: job.sequence,
          assurance: job.assurance,
          output
        }
      } finally {
        ledger.close()
      }
    }
    case 'finalize': {
      const outputPath = requireOutputPath(input)
      const caller = actor(input, nowSec)
      const receipt = readSignature(absoluteFile(arg(input, '--signature-receipt')))
      const ledger = deps.openLedger(ledgerPath, root, trustProfile)
      try {
        const issued = ledger.commitSignature({
          ...caller,
          intentId: receipt.intentId,
          signature: receipt.signature,
          expected: {
            payloadSha256: receipt.payloadSha256,
            signerKid: receipt.signerKid,
            signingMessageSha256: receipt.signingMessageSha256
          }
        })
        if (
          issued.intentId !== receipt.intentId ||
          issued.payloadSha256 !== receipt.payloadSha256
        ) {
          return refuse('COMMERCIAL_ISSUER_HANDOFF_INVALID')
        }
        const bytes = ledger.readIssuedBytes(issued.intentId)
        if (sha256(bytes) !== issued.fileSha256) return refuse('COMMERCIAL_ISSUER_HANDOFF_INVALID')
        // An output failure never rolls back the committed license. Export recovers exact bytes.
        return { ...issued, output: publishResult(publish, outputPath, bytes) }
      } finally {
        ledger.close()
      }
    }
    case 'export': {
      const outputPath = requireOutputPath(input)
      const intentId = UuidSchema.safeParse(arg(input, '--intent-id'))
      if (!intentId.success) return refuse('COMMERCIAL_ISSUER_ARGS_INVALID')
      const ledger = deps.openLedger(ledgerPath, root, trustProfile)
      try {
        const output = publishResult(publish, outputPath, ledger.readIssuedBytes(intentId.data))
        return { state: 'exported', intentId: intentId.data, output }
      } finally {
        ledger.close()
      }
    }
  }
}
