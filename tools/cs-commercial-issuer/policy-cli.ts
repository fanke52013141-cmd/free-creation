/** Seller-only command. Never invoke a signer or accept private key material here. */
import { COMMERCIAL_OFFLINE_RELEASE } from '../../build/commercial-offline-release.ts'
import { runPolicyOperator } from './policy-command.ts'

const help = `Free Creation offline root revocation policies (not license issuance)
Every operation: --root-public <approved public root.json> --journal <dedicated policy.sqlite>
All files must be local, absolute paths. Never supply private keys.
  init     --actor-ref <id> --approval-ref <new-journal approval>
  status   --stream <license-revocations|issuer-revocations>
  prepare  --actor-ref <id> --review <review.json> --out <root-request.json>
  finalize --actor-ref <id> --signature-receipt <root-receipt.json> --out <policy.cspolicy>
  export   --policy-id <uuid> --out <policy.cspolicy>
See docs/security/08-commercial-offline-lifecycle.md. No signing or automatic delivery.`

const argv = process.argv.slice(2)
if (argv.length === 1 && ['--help', 'help'].includes(argv[0])) {
  process.stdout.write(help + '\n')
} else {
  process.stderr.on('error', () => {
    /* The journal, not stderr, is authoritative. */
  })
  try {
    if (process.platform !== 'win32') process.umask(0o077)
    const result = runPolicyOperator(argv, {
      approvedRootKid: COMMERCIAL_OFFLINE_RELEASE.approvedRootKid,
      diagnostic(event) {
        process.stderr.write(
          JSON.stringify({ ...event, ...(event.event === 'failure' ? { ok: false } : {}) }) + '\n'
        )
      }
    })
    process.stdout.write(JSON.stringify(result) + '\n')
  } catch {
    // Failure already has one redacted terminal event. No raw exception or operator path.
    process.exitCode = 1
  }
}
