interface ReviewSubject {
  nodeId: string
  portId: string
}

export type ReviewBindingIssue = 'owner' | 'subjects' | 'gates'

/** Shared topology predicate. Runtime still verifies media-carrier identity and actual evidence. */
export function reviewBindingIssue(input: {
  reviewNodeId: string
  owner?: string
  subjectSources: readonly ReviewSubject[]
  gatedNodeIds: readonly string[]
  priorOwners: ReadonlySet<string>
  controls: { has(id: string): boolean }
  subjectConnected: (subject: ReviewSubject) => boolean
  allowExternalSubject?: boolean
}): ReviewBindingIssue | undefined {
  const { owner, reviewNodeId, subjectSources, gatedNodeIds } = input
  if (!owner || owner === reviewNodeId || input.priorOwners.has(owner)) return 'owner'
  if (
    !subjectSources.length ||
    new Set(subjectSources.map(({ nodeId, portId }) => JSON.stringify([nodeId, portId]))).size !==
      subjectSources.length ||
    subjectSources.some(
      (source) =>
        (!input.allowExternalSubject && source.nodeId !== owner) || !input.subjectConnected(source)
    )
  )
    return 'subjects'
  if (
    new Set(gatedNodeIds).size !== gatedNodeIds.length ||
    gatedNodeIds.some((id) => id === owner || id === reviewNodeId || !input.controls.has(id))
  )
    return 'gates'
  return undefined
}
