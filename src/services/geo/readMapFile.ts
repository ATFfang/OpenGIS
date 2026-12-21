// Construct the snapshot in the renderer. Each Blob owns its bytes so that
// previous IPC buffers can be collected before the next chunk arrives.
export async function readMapFile(path: string, name: string): Promise<File> {
  const api = window.electronAPI
  if (!api) throw new Error('File access requires Electron')
  const parts: Blob[] = []
  let offset = 0
  let version: string | undefined
  while (true) {
    const result = await api.readFileChunk(path, offset, version)
    if (!result.success) throw new Error(result.error)
    parts.push(new Blob([result.buffer]))
    offset += result.buffer.byteLength
    if (offset === result.size) return new File(parts, name)
    if (!result.buffer.byteLength || offset > result.size) throw new Error('Invalid file chunk')
    version = result.version
  }
}
