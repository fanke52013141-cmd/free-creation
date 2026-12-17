/** Production operator entry. This process never signs, provisions keys, or executes a signer. */
import { COMMERCIAL_OFFLINE_RELEASE } from '../../build/commercial-offline-release.ts'
import { CommercialBuildError } from '../../scripts/commercial-build-profile.ts'
import { CommercialLedger, CommercialLedgerError } from '../cs-issuer/commercial-ledger.ts'
import { CommercialTrustProfileError } from '../cs-issuer/commercial-trust-profile.ts'
import { runCommercialIssuer } from './command.ts'
import { CommercialIssuerCliError } from './files.ts'

const HELP = `Free Creation offline commercial issuer
All file paths are absolute and local. Every operation requires --root-public <root.json> --ledger <issuer.sqlite>.

  approve  --actor-ref <id> --order-ref <id> --seat-ref <id> --approval-ref <id>
  prepare  --actor-ref <id> --order-ref <id> --seat-ref <id> --request <device.csreq>
           [--issuer-cert <issuer-envelope.json>] --out <signing-request.json>
  finalize --actor-ref <id> --signature-receipt <signature.json> --out <license.cslicense>
  export   --intent-id <uuid> --out <license.cslicense>

Only prepare produces a request for an external signer. This tool does not sign or accept private keys.
New commercial issuance requires verified TPM evidence and is unavailable until a real verifier passes release review.`

const argv = process.argv.slice(2)
if (argv.length === 1 && (argv[0] === '--help' || argv[0] === 'help')) {
  process.stdout.write(HELP + '\n')
} else {
  try {
    // Windows isolation is provided by the operator directory ACL; only change this process's Unix mask.
    if (process.platform !== 'win32') process.umask(0o077)
    const result = runCommercialIssuer(argv, {
      approvedRootKid: COMMERCIAL_OFFLINE_RELEASE.approvedRootKid,
      openLedger: (path, root, profile) => new CommercialLedger(path, root, profile)
    })
    process.stdout.write(JSON.stringify(result) + '\n')
  } catch (error) {
    // Stable codes only: never write raw order references, requests, keys, receipts, or paths.
    const code =
      error instanceof CommercialBuildError ||
      error instanceof CommercialLedgerError ||
      error instanceof CommercialTrustProfileError ||
      error instanceof CommercialIssuerCliError
        ? error.code
        : 'COMMERCIAL_ISSUER_UNEXPECTED_FAILURE'
    process.stderr.write(JSON.stringify({ ok: false, code }) + '\n')
    process.exitCode = 1
  }
}
