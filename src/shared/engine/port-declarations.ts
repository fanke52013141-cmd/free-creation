import type { PortCardinality, PortDecl, PortSchemaRef } from '../types'

interface PortOptions {
  exclusiveGroup?: string
  required?: boolean
  cardinality?: PortCardinality
  schema?: PortSchemaRef
}

export const input = (
  id: string,
  name: string,
  type: PortDecl['type'],
  description: string,
  options: PortOptions = {}
): PortDecl => ({
  id,
  name,
  dir: 'in',
  ...(options.exclusiveGroup ? { exclusiveGroup: options.exclusiveGroup } : {}),
  type,
  description,
  required: options.required ?? false,
  cardinality: options.cardinality ?? 'one',
  schema: options.schema
})

export const output = (
  id: string,
  name: string,
  type: PortDecl['type'],
  description: string,
  options: PortOptions = {}
): PortDecl => ({
  id,
  name,
  dir: 'out',
  type,
  description,
  required: options.required ?? true,
  cardinality: options.cardinality ?? 'one',
  schema: options.schema
})
