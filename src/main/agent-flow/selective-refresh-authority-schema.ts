/** Immutable consent provenance, not an executable permission after a restart. */
export const SELECTIVE_REFRESH_AUTHORITY_DDL = `
  CREATE TABLE flow_selective_refresh_authorities (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    coordinator_id TEXT NOT NULL, run_id TEXT NOT NULL, operation_id TEXT NOT NULL,
    owner_digest TEXT NOT NULL, epoch TEXT NOT NULL,
    selected_json TEXT NOT NULL CHECK(json_valid(selected_json)),
    approved_json TEXT NOT NULL CHECK(json_valid(approved_json)),
    state TEXT NOT NULL CHECK(state IN ('confirmed','declined')),
    created_at INTEGER NOT NULL,
    PRIMARY KEY(project_id,coordinator_id,run_id,operation_id)
  );
`;
