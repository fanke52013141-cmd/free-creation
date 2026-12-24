/** The desktop resolves IDs against this project and checks the actual file. No provider calls. */
export async function missingFrameImages(
  projectId: string,
  mediaIds: string[]
): Promise<Set<string>> {
  const ids = [...new Set(mediaIds)]
  const missing = new Set<string>()
  for (let i = 0; i < ids.length; i += 64) {
    const response = await window.api.checkProjectMediaFiles(projectId, ids.slice(i, i + 64))
    if (!response.ok) throw new Error('无法核对首帧文件')
    for (const id of response.data.missingMediaIds) missing.add(id)
  }
  return missing
}
