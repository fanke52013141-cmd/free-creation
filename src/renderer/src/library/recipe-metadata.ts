/** 提示词配方变量的展示文案：外部导入或高级配方可通过 metadata 提供中文标签与占位提示，缺省回退变量名。 */
function stringMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  )
}

export function recipeVariableLabel(metadata: Record<string, unknown>, name: string): string {
  return stringMap(metadata.variableLabels)[name]?.trim() || name
}

export function recipeVariablePlaceholder(metadata: Record<string, unknown>, name: string): string {
  return stringMap(metadata.variablePlaceholders)[name]?.trim() || `填写 ${recipeVariableLabel(metadata, name)}`
}
