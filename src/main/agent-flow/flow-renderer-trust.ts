import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Only main's selected, actual load entry may be trusted. Chunk-relative paths and the
 * currently displayed page are not authorities. This value is never accepted over IPC. */
export type FlowRendererEntry =
  { kind: 'file'; path: string } | { kind: 'development'; url: string }

export interface FlowRendererTrust {
  readonly pages: readonly string[]
  allows(raw: string): boolean
}

function canonicalPage(raw: string): string | null {
  try {
    const url = new URL(raw)
    url.hash = ''
    return url.href
  } catch {
    return null
  }
}

/** No implicit trust for alternate windows or callers that do not declare a load entry. */
export const denyFlowRendererTrust: FlowRendererTrust = Object.freeze({
  pages: Object.freeze([]),
  allows: () => false
})

export function createFlowRendererTrust(entry: FlowRendererEntry): FlowRendererTrust {
  let page: string | null = null
  if (entry.kind === 'file') {
    if (isAbsolute(entry.path)) page = canonicalPage(pathToFileURL(entry.path).href)
  } else {
    try {
      const url = new URL(entry.url)
      if (
        ['http:', 'https:'].includes(url.protocol) &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
        !url.username &&
        !url.password
      )
        page = canonicalPage(url.href)
    } catch {
      // A misconfigured development entry does not broaden trust.
    }
  }
  if (!page) return denyFlowRendererTrust
  const pages = Object.freeze([page])
  return Object.freeze({
    pages,
    allows: (raw: string) => canonicalPage(raw) === page
  })
}
