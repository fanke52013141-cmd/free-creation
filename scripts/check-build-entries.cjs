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

const LITE_REQUIRED = ['main/index.js', 'preload/index.js', 'renderer/index.html']
function checkEntries(out, qa, lite = false) {
  if (qa && lite) throw new Error('LITE_QA_CONFLICT')
  const required = lite ? LITE_REQUIRED : REQUIRED
  if (lite) for (const file of REQUIRED.filter(file => !required.includes(file))) {
    if (statSync(join(out, file), { throwIfNoEntry: false })) throw new Error('EXCLUDED_LITE_ENTRY:' + file)
  }
  for (const file of required) {
    const entry = statSync(join(out, file), { throwIfNoEntry: false })
    if (!entry?.isFile() || !entry.size) throw new Error('BUILD_ENTRY_MISSING:' + file)
  }
  for (const name of QA) {
    const entry = statSync(join(out, 'main', name + '.js'), { throwIfNoEntry: false })
    if (!qa && entry) throw new Error('QA_ENTRY_IN_RELEASE:' + name)
    if (qa && (!entry?.isFile() || !entry.size)) throw new Error('QA_ENTRY_MISSING:' + name)
  }
  return { target: lite ? 'lite' : qa ? 'qa' : 'production', required: required.length, qaEntries: qa ? QA.length : 0 }
}
if (require.main === module) {
  console.log('BUILD_ENTRY_CHECK', checkEntries('out', process.argv.includes('--qa'), process.argv.includes('--lite')))
}
module.exports = { checkEntries, REQUIRED, QA, LITE_REQUIRED }
