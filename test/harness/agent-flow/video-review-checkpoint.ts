// Test harness only. Observe the editor the canvas actually mounted, not a second
// dynamic import of a Vite/Zustand module (which need not own that editor).
export function videoReviewSurfaceProbe(projectId: string): string {
  return `(()=>{
    if (document.querySelector('.boot-screen-error')) return 'BOOT_FAILED';
    if (document.querySelector('[role="dialog"][aria-label="检测到未保存副本"]')) return 'RECOVERY_REQUIRED';
    if (document.querySelector('.project-home')) return 'HOME';
    const page = document.querySelector('[data-local-agent-project]');
    if (!page) return 'LOADING';
    if (page.getAttribute('data-local-agent-project') !== ${JSON.stringify(projectId)}) return 'WRONG_PROJECT';
    const editor = window.__canvasEditor;
    const container = editor?.getContainer?.();
    return page.querySelector('.tl-canvas') && container && page.contains(container)
      ? 'READY' : 'MOUNTING';
  })()`
}

export interface ReviewCheckpoint {
  projectId: string
  graphVersion: number
  reviewId: string
  versionId: string
}

type Decision = { passed?: boolean; reviewId?: string; subjects?: Array<{ versionId?: string }> }
export function negativeReviewCheckpoint(
  projectId: string,
  revision: number,
  persisted: Decision,
  displayed: Decision
): ReviewCheckpoint {
  if (
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    persisted?.passed !== false ||
    displayed?.passed !== false ||
    !persisted.reviewId ||
    displayed.reviewId !== persisted.reviewId ||
    !persisted.subjects?.[0]?.versionId ||
    displayed.subjects?.[0]?.versionId !== persisted.subjects[0].versionId
  )
    throw new Error('VISUAL_REVIEW_SAVE_READBACK_MISMATCH')
  return {
    projectId,
    graphVersion: revision,
    reviewId: persisted.reviewId,
    versionId: persisted.subjects[0].versionId
  }
}

export function assertVideoReviewReopen(
  expected: ReviewCheckpoint,
  actual: ReviewCheckpoint
): void {
  if (
    !expected ||
    actual.projectId !== expected.projectId ||
    !Number.isSafeInteger(expected.graphVersion) ||
    expected.graphVersion < 1 ||
    actual.graphVersion < expected.graphVersion ||
    actual.reviewId !== expected.reviewId ||
    actual.versionId !== expected.versionId
  )
    throw new Error('VISUAL_REVIEW_REOPEN_CHECKPOINT_MISMATCH')
}
