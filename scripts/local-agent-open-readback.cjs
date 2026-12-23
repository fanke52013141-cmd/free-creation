// Compare two independent paths: the CLI open receipt (SQLite metadata) and
// the subsequent renderer IPC read (saved project file, including tldraw).
function matchesCanvasOpenReadback(projectId, name, revision, receipt, opened) {
  const matches = meta =>
    meta?.id === projectId && meta.name === name && meta.graphVersion === revision
  const store = opened?.data?.tldrawSnapshot?.store
  return Number.isSafeInteger(revision) && revision >= 0 &&
    receipt?.status === 'completed' && receipt.data?.opened === true && matches(receipt.data.meta) &&
    opened?.ok === true && matches(opened.data?.meta) &&
    !!store && Object.values(store).some(record => record?.typeName === 'page')
}
module.exports = { matchesCanvasOpenReadback }
