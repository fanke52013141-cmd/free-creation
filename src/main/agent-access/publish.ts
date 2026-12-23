import { getDb } from '../store/db'

// Recover existing historical receipts only; never create, authorize or execute new jobs.
export function recoverAbandonedPublishRequests(): void {
  getDb()
    .prepare(
      "UPDATE director_publish_requests SET status='failed', error='PUBLISH_OUTCOME_UNKNOWN', updated_at=? WHERE status='executing'"
    )
    .run(Date.now())
}
