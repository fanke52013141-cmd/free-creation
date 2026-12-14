import type { PortDecl } from '../types'
import {
  codePortConfigErrors,
  codeParamPortId,
  mapVarTypeToPortType,
  outputFieldPortId,
  parseCodeConfigs
} from './executors/code'
import { input, output } from './port-declarations'

const JSON_ANY = { id: 'json.any', version: 1 }
const PREVIS_CAMERA = { id: 'previs.camera', version: 1 }

export function resolveCodePorts(config: string): { in: PortDecl[]; out: PortDecl[] } {
  const cfg = parseCodeConfigs(config)
  const configErrors = codePortConfigErrors(config)
  // 配置有冲突时不暴露半真半假的动态端口；执行器会提供相同的硬错误。
  const paramPorts: PortDecl[] = (configErrors.length ? [] : cfg.params).map((p) => {
    const type = mapVarTypeToPortType(p.type)
    return {
      id: codeParamPortId(p),
      name: p.name,
      dir: 'in',
      type,
      description: `自定义参数：${p.name}（${p.type}）`,
      required: false,
      cardinality: p.cardinality ?? 'one',
      ...(type === 'json' ? { schema: JSON_ANY } : {}),
      ...(type === 'camera' ? { schema: PREVIS_CAMERA } : {})
    }
  })
  const outputFields = configErrors.length
    ? []
    : cfg.outputMode === 'fields'
      ? cfg.outputs
      : [{ name: cfg.outputName, type: cfg.outputType }]
  return {
    in: [
      input('in-text', '文本输入', 'text', '代码运行时 input.text 读取的合并文本。', {
        cardinality: 'many'
      }),
      input('in-json', '数据输入', 'json', '代码运行时 input.json 读取的结构化值列表。', {
        cardinality: 'many',
        schema: JSON_ANY
      }),
      ...paramPorts
    ],
    out: outputFields.map((field) => {
      const type = mapVarTypeToPortType(field.type)
      return output(
        outputFieldPortId(field),
        field.name,
        type,
        `代码 return 对象字段 ${field.name}（${field.type}）。`,
        {
          ...(type === 'json' ? { schema: JSON_ANY } : {}),
          ...(type === 'camera' ? { schema: PREVIS_CAMERA } : {})
        }
      )
    })
  }
}
