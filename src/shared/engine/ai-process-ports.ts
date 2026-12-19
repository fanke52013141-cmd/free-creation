import type { PortDecl, PortSchemaRef } from '../types'
import { input, output } from './port-declarations'

const JSON_ANY: PortSchemaRef = { id: 'json.any', version: 1 }

/** Physical canvas ports. Flow command admission is a separate, deliberately narrower contract. */
export const AI_PROCESS_PORTS: { in: PortDecl[]; out: PortDecl[] } = {
  in: [
    input('in-text', '文本', 'text', '一个或多个上游文本，作为本次转换的输入。', {
      cardinality: 'many'
    }),
    input('in-json', 'JSON 上下文', 'json', '可选的结构化上下文，注入本次转换。', {
      schema: JSON_ANY
    }),
    input('in-images', '图片', 'image', '一张或多张图片，需选择已验证图片输入能力的模型。', {
      cardinality: 'many'
    })
  ],
  out: [
    output('out-text', '文本', 'text', '模型返回的纯文本结果。', { required: false }),
    output('out-markdown', 'Markdown', 'markdown', '模型返回的 Markdown 结果。', {
      required: false
    }),
    output('out-json', 'JSON', 'json', '模型返回并校验后的结构化值（按所选 Schema）。', {
      required: false,
      schema: JSON_ANY
    })
  ]
}
