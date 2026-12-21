import { open } from 'fs/promises'

// Keep the IPC payload bounded independently of the size of the dataset.
const CHUNK_BYTES = 8 * 1024 * 1024

export async function readBufferChunk(path: string, offset: number, expectedVersion?: string) {
  const file = await open(path, 'r')
  try {
    const info = await file.stat()
    const version = [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':')
    if (!info.isFile() || !Number.isSafeInteger(offset) || offset < 0 || offset > info.size) {
      throw new Error('Invalid file or offset')
    }
    if (offset > 0 && expectedVersion !== version) throw new Error('File changed while reading')
    const length = Math.min(CHUNK_BYTES, info.size - offset)
    const bytes = new Uint8Array(length)
    let filled = 0
    while (filled < length) {
      const { bytesRead } = await file.read(bytes, filled, length - filled, offset + filled)
      if (!bytesRead) throw new Error('Unexpected end of file')
      filled += bytesRead
    }
    const after = await file.stat()
    if (after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) {
      throw new Error('File changed while reading')
    }
    return { success: true as const, buffer: bytes.buffer, size: info.size, version }
  } finally {
    await file.close()
  }
}
