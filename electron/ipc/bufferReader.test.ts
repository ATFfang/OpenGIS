import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readBufferChunk } from './bufferReader'

describe('chunked file reads', () => {
  let directory: string
  let path: string

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'opengis-buffer-'))
    path = join(directory, 'large.geojson')
  })

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  it('reads beyond the former 100 MiB limit and returns only the final bytes', async () => {
    const offset = 100 * 1024 * 1024 + 1
    const file = await open(path, 'w')
    try {
      await file.write('末尾', offset, 'utf8')
    } finally {
      await file.close()
    }
    const first = await readBufferChunk(path, 0)
    expect(first.buffer.byteLength).toBeLessThan(first.size)
    const last = await readBufferChunk(path, offset, first.version)
    expect(new TextDecoder().decode(last.buffer)).toBe('末尾')
  })

  it('rejects a changed snapshot and supports restarting from the beginning', async () => {
    await writeFile(path, 'old')
    const first = await readBufferChunk(path, 0)
    await writeFile(path, 'replacement')
    await expect(readBufferChunk(path, 1, first.version)).rejects.toThrow('File changed')
    expect(new TextDecoder().decode((await readBufferChunk(path, 0)).buffer)).toBe('replacement')
  })
})
