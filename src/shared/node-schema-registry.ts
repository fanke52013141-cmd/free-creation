import type { PortSchemaRef } from './types'

/** Renderer-safe registry; validators remain in node-schemas. */
export function nodeSchemaRegistered(schema: PortSchemaRef): boolean {
  return (
    `${schema.id}@${schema.version}` === 'flow.plan-text@1' ||
    `${schema.id}@${schema.version}` === 'flow.script-card@1' ||
    `${schema.id}@${schema.version}` === 'json.any@1' ||
    `${schema.id}@${schema.version}` === 'review.decision@1' ||
    `${schema.id}@${schema.version}` === 'flow.state@1' ||
    `${schema.id}@${schema.version}` === 'storyboard.shots@1' ||
    `${schema.id}@${schema.version}` === 'storyboard.shots@2' ||
    `${schema.id}@${schema.version}` === 'list.items@1' ||
    `${schema.id}@${schema.version}` === 'character.profile@1' ||
    `${schema.id}@${schema.version}` === 'scene.definition@1' ||
    `${schema.id}@${schema.version}` === 'shot.definition@1' ||
    `${schema.id}@${schema.version}` === 'prompt.bundle@1' ||
    `${schema.id}@${schema.version}` === 'previs.camera@1' ||
    `${schema.id}@${schema.version}` === 'voice.profile@1' ||
    `${schema.id}@${schema.version}` === 'voice.subtitle@1' ||
    `${schema.id}@${schema.version}` === 'website.link@1'
  )
}
