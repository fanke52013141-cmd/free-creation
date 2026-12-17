// Synthetic independent processes, no signing key, real customer data, or external delivery.
import { PolicyJournal } from '../../tools/cs-commercial-issuer/policy-journal.ts'

process.once('message', ({ file, root, actor, reviewText, receiptText, exitAfterCommit }) => {
  const db = PolicyJournal.open(file, root)
  process.once('message', () => {
    let state
    try {
      if (receiptText) {
        state = db.finalize(receiptText, actor).state
        if (exitAfterCommit) process.exit(71)
      } else {
        state = db.prepare(reviewText, actor).state
      }
    } catch (error) {
      state = error.code ?? 'unexpected'
    } finally {
      db.close()
    }
    process.send(state, () => process.disconnect())
  })
  process.send('ready')
})
