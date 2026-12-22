// Built-in structures contain only portable canvas inputs; never project media or execution results.
export interface OfficialFlowDefinition {
  id: string
  name: string
  version: number
  category: 'creative' | 'storyboard' | 'media'
  nodes: {
    nodeType: string
    title: string
    dx: number
    dy: number
    w: number
    h: number
    text?: string
    config?: string
  }[]
  edges: {
    fromIdx: number
    toIdx: number
    fromPort: string
    toPort: string
    connectOrder?: number
  }[]
}

export interface OfficialFlowTemplate extends OfficialFlowDefinition {
  createdAt: number
  nodeCount: number
}
