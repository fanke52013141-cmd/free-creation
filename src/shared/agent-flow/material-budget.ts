/** Count exactly the UTF-8 JSON sent to the manifest, not JS UTF-16 code units. */
export const contextValueBytes = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value ?? null)).byteLength

export function contextMaterialBudget(
  material: string, retainedBytes: number, limitBytes: number
): { text: string; replacementBytes: number; totalBytes: number; exceeded: boolean } {
  const text = material.trim()
  const replacementBytes = contextValueBytes(text)
  const totalBytes = retainedBytes + replacementBytes
  return { text, replacementBytes, totalBytes, exceeded: totalBytes > limitBytes }
}
