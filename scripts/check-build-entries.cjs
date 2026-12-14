/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const { statSync } = require('node:fs')
const { join } = require('node:path')

const QA = [
  'agent-flow-c0', 'agent-flow-model-probe', 'agent-flow-assets', 'agent-flow-commands',
  'agent-flow-desktop', 'media-local', 'save-recovery'
]
const REQUIRED = [
  'main/index.js', 'main/local-agent.js', 'preload/index.js', 'preload/license.js',
  'renderer/index.html', 'renderer/license.html'
]

function checkEntries(out, qa) {
  for (const file of REQUIRED) {
    const entry = statSync(join(out, file), { throwIfNoEntry: false })
    if (!entry?.isFile() || !entry.size) throw new Error('BUILD_ENTRY_MISSING:' + file)
  }
  for (const name of QA) {
    const entry = statSync(join(out, 'main', name + '.js'), { throwIfNoEntry: false })
    if (!qa && entry) throw new Error('QA_ENTRY_IN_RELEASE:' + name)
    if (qa && (!entry?.isFile() || !entry.size)) throw new Error('QA_ENTRY_MISSING:' + name)
  }
  return { target: qa ? 'qa' : 'production', required: REQUIRED.length, qaEntries: qa ? QA.length : 0 }
}
if (require.main === module) {
  console.log('BUILD_ENTRY_CHECK', checkEntries('out', process.argv.includes('--qa')))
}
module.exports = { checkEntries, REQUIRED, QA }
