import { registerHooks } from 'node:module'

// Mirrors the Vitest-only historical profile in the real subprocess transaction tests.
// Match one source URL, expose no override on the application CLI or package, unregister before handling messages.
const releaseConfig = new URL('../../build/commercial-offline-release.ts', import.meta.url).href
const fixtureConfig = new URL('./commercial-issuer-possession-profile.mjs', import.meta.url).href
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context)
    if (resolved.url === releaseConfig && context.parentURL !== fixtureConfig) {
      return { url: fixtureConfig, shortCircuit: true }
    }
    return resolved
  }
})
const { CommercialLedger } = await import('../../tools/cs-issuer/commercial-ledger.ts')
hook.deregister()

// Local concurrency harness. No signing keys, no real orders, no external service.
process.once('message', (fixture) => {
  let ledger
  try {
    ledger = new CommercialLedger(fixture.database, fixture.root)
    process.send({ state: 'ready' })
  } catch (error) {
    process.send({ state: 'error', error: String(error) }, () => process.disconnect())
    return
  }
  process.once('message', () => {
    let result
    try {
      if (fixture.signed) {
        // The SQLite transaction has returned; force termination before sending or exporting.
        ledger.commitSignature(fixture.signed)
        process.exit(71)
      }
      const approval = ledger.approvePurchase(fixture.approval)
      const issue = ledger.prepareInitialIssue(fixture.issue)
      result = { state: 'result', approval, issue }
    } catch (error) {
      result = { state: 'error', error: String(error) }
    } finally {
      ledger.close()
    }
    process.send(result, () => process.disconnect())
  })
})
