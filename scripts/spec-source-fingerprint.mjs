// A receipt may follow its source commit only by adding the G1 recorder's own outputs.
// New runtime or packaging directories must fail closed without extending a fragile allow-list.
const projectedEvidence = /^docs\/spec-evidence\/[0-9a-f]{12}-\d{17}\/(?:named-assertions|receipt)\.json$/
/** @returns {boolean} Whether the working tree differs only by projected evidence. */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- Plain Node ESM; its typed public signature is declared in spec-source-fingerprint.d.mts.
export function sameEvidenceSource(tryGit, commit) {
  const changed = tryGit('diff', '--no-renames', '--name-only', '-z', commit, '--')
  const untracked = tryGit('ls-files', '--others', '--exclude-standard', '-z')
  if (typeof changed !== 'string' || typeof untracked !== 'string') return false
  return (changed + untracked).split('\0').filter(Boolean).every(
    (path) => path === 'docs/spec-inventory.json' || projectedEvidence.test(path)
  )
}
