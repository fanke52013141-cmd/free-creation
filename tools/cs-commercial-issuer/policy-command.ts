/** Separate seller operator program, never registered with application CLI, MCP, or Electron. */
import { FILE_SIZE_LIMITS } from '../../packages/license-protocol/src/types.ts'
import { productionTrust } from './command.ts'
import {
  absoluteFile,
  CommercialIssuerCliError,
  publishIssuerOutput,
  readIssuerInput,
  refuse,
  requireIssuerOutputPath
} from './files.ts'
import { CommercialBuildError } from '../../scripts/commercial-build-profile.ts'
import { PolicyJournal, PolicyJournalError, type PolicyResult } from './policy-journal.ts'

const common = ['--root-public', '--journal'] as const
const commands = {
  init: [...common, '--actor-ref', '--approval-ref'],
  status: [...common, '--stream'],
  prepare: [...common, '--actor-ref', '--review', '--out'],
  finalize: [...common, '--actor-ref', '--signature-receipt', '--out'],
  export: [...common, '--policy-id', '--out']
} as const

function parse(argv: readonly string[]): {
  command: keyof typeof commands
  arg: (key: string) => string
} {
  const [name, ...options] = argv
  if (!name || !Object.hasOwn(commands, name)) return refuse('COMMERCIAL_ISSUER_ARGS_INVALID')
  const command = name as keyof typeof commands
  const keys: readonly string[] = commands[command]
  if (options.length !== keys.length * 2) return refuse('COMMERCIAL_ISSUER_ARGS_INVALID')
  const fields = new Map<string, string>()
  for (let n = 0; n < options.length; n += 2) {
    const key = options[n],
      value = options[n + 1]
    if (
      !keys.includes(key) ||
      fields.has(key) ||
      !value ||
      value.length > 4096 ||
      value.startsWith('--') ||
      /[\r\n\0]/.test(value)
    )
      return refuse('COMMERCIAL_ISSUER_ARGS_INVALID')
    fields.set(key, value)
  }
  return {
    command,
    arg: (key: string) => fields.get(key) ?? refuse('COMMERCIAL_ISSUER_ARGS_INVALID')
  }
}

type Phase = 'arguments' | 'authority' | 'journal' | 'input' | 'transaction' | 'publication'
export type PolicyDiagnostic = {
  event: 'start' | 'success' | 'failure'
  operation: keyof typeof commands | 'unknown'
  phase: Phase
  elapsedMs: number
  code?: string
}
export function policyErrorCode(error: unknown): string {
  return error instanceof CommercialBuildError ||
    error instanceof CommercialIssuerCliError ||
    error instanceof PolicyJournalError
    ? error.code
    : 'POLICY_OPERATOR_UNEXPECTED_FAILURE'
}
export type PolicyDependencies = {
  diagnostic?: (event: PolicyDiagnostic) => void
  approvedRootKid: string | null
  nowSec?: () => number
  writeOutput?: typeof publishIssuerOutput
}

export function runPolicyOperator(argv: readonly string[], deps: PolicyDependencies): PolicyResult {
  const operation = Object.hasOwn(commands, argv[0])
    ? (argv[0] as keyof typeof commands)
    : 'unknown'
  const start = performance.now()
  let phase: Phase = 'arguments'
  function trace(event: PolicyDiagnostic['event'], code?: string): void {
    try {
      deps.diagnostic?.({
        event,
        operation,
        phase,
        elapsedMs: Math.max(0, Math.round(performance.now() - start)),
        ...(code ? { code } : {})
      })
    } catch {
      /* Optional diagnostics never decide journal state or command success. */
    }
  }
  trace('start')
  try {
    const result = execute(argv, deps, (current) => {
      phase = current
    })
    trace('success')
    return result
  } catch (error) {
    trace('failure', policyErrorCode(error))
    throw error
  }
}

function execute(
  argv: readonly string[],
  deps: PolicyDependencies,
  stage: (phase: Phase) => void
): PolicyResult {
  const { command, arg } = parse(argv)
  stage('authority')
  const root = productionTrust(absoluteFile(arg('--root-public')), deps.approvedRootKid)
  stage('journal')
  const journal = absoluteFile(arg('--journal'))
  const caller = (): { actorRef: string; nowSec: number } => ({
    actorRef: arg('--actor-ref'),
    nowSec: deps.nowSec?.() ?? Math.floor(Date.now() / 1000)
  })
  if (command === 'init')
    return PolicyJournal.initialize(journal, root, {
      ...caller(),
      approvalRef: arg('--approval-ref')
    })

  const db = PolicyJournal.open(journal, root)
  try {
    if (command === 'status') return db.status(arg('--stream'))
    stage('input')
    const path = requireIssuerOutputPath(arg('--out'))
    if (!path.toLowerCase().endsWith(command === 'prepare' ? '.json' : '.cspolicy'))
      return refuse('COMMERCIAL_ISSUER_ARGS_INVALID')
    const read = (key: string, cap: number): string => {
      const contents = readIssuerInput(absoluteFile(arg(key)), cap)
      stage('transaction')
      return contents
    }
    if (command === 'export') stage('transaction')
    const result =
      command === 'prepare'
        ? db.prepare(read('--review', FILE_SIZE_LIMITS.policy), caller())
        : command === 'finalize'
          ? db.finalize(read('--signature-receipt', 8192), caller())
          : db.export(arg('--policy-id'))
    if (!('bytes' in result) || result.bytes === undefined) return result
    // At this point the journal is durable. Never compensate a publication failure by
    // allocating a different sequence. Retry the same review, or export the committed ID.
    stage('publication')
    const { bytes, ...summary } = result
    try {
      const output = (deps.writeOutput ?? publishIssuerOutput)(path, bytes)
      return command === 'export' && summary.state === 'committed'
        ? { ...summary, state: 'exported', output }
        : { ...summary, output }
    } catch (error) {
      if (error instanceof CommercialIssuerCliError) throw error
      return refuse('COMMERCIAL_ISSUER_OUTPUT_FAILED')
    }
  } finally {
    db.close()
  }
}
