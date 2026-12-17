/** Read-only operator CLI. Only the independently reviewed public release configuration is trusted. */
import { readFileSync } from 'node:fs'
import { auditDeviceRecords } from './commercial-field-evidence.ts'
import { COMMERCIAL_OFFLINE_RELEASE as release } from '../build/commercial-offline-release.ts'
import {
  CommercialIntegrityError,
  prepareInstallerReceipt,
  prepareInventory,
  verifyInventory,
  verifyDelivery,
  verifyRepairMedia
} from '../build/commercial-integrity.ts'

async function run(args: string[]): Promise<object> {
  const [action, arg1, arg2, arg3] = args
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const identity = {
    version,
    electronVersion: release.approvedElectronVersion,
    licenseRootKid: release.approvedRootKid
  }
  if (action === 'prepare-inventory' && args.length === 2)
    return { stage: 'requires-external-signature', job: await prepareInventory(arg1, identity) }
  if (action === 'verify-inventory' && args.length === 2)
    return { stage: 'inventory-verified', ...(await verifyInventory(arg1, identity)) }
  if (action === 'prepare-receipt' && args.length === 3)
    return {
      stage: 'requires-external-signature',
      job: await prepareInstallerReceipt(arg1, arg2, identity)
    }
  if (action === 'verify-repair' && args.length === 3)
    return {
      stage: 'replacement-bytes-verified',
      ...(await verifyRepairMedia(arg1, arg2, identity))
    }
  if ((action === 'verify-delivery' || action === 'audit-devices') && args.length === 4) {
    const paired = await verifyDelivery(arg1, arg2, arg3, identity)
    if (action === 'verify-delivery') return { stage: 'inventory-and-receipt-matched', ...paired }
    if (process.stdin.isTTY)
      throw new CommercialIntegrityError('COMMERCIAL_RELEASE_EVIDENCE_INVALID')
    const audit = await auditDeviceRecords(process.stdin, paired)
    return { stage: 'field-records-consistent-only', ...paired, ...audit }
  }
  throw new CommercialIntegrityError('COMMERCIAL_RELEASE_ARGUMENT_INVALID')
}

void run(process.argv.slice(2)).then(
  (result) => console.log(JSON.stringify({ ok: true, ...result, releaseAuthorized: false })),
  (error) => {
    const code =
      error instanceof CommercialIntegrityError ? error.code : 'COMMERCIAL_RELEASE_IO_FAILED'
    console.error(JSON.stringify({ ok: false, code, releaseAuthorized: false }))
    process.exitCode = 1
  }
)
