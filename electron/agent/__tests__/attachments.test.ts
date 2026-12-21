import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { injectAttachments } from '../attachments.ts'

describe('injectAttachments (TS port of _inject_attachments)', () => {
  it('inlines text file content and mentions binary files by path only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'opengis-att-'))
    try {
      const txt = join(dir, 'notes.txt')
      const bin = join(dir, 'dem.tif')
      writeFileSync(txt, 'hello attachment')
      writeFileSync(bin, Buffer.from([1, 2, 3]))
      const out = injectAttachments('see attached', [
        { name: 'notes.txt', path: txt, type: 'file' },
        { name: 'dem.tif', path: bin, type: 'file' },
      ])
      expect(out).toContain('see attached')
      expect(out).toContain('hello attachment')
      expect(out).toContain('Attached binary file')
      expect(out).toContain(bin)
      expect(out).not.toContain('hello attachmenthello')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns the message unchanged when there are no attachments', () => {
    expect(injectAttachments('hi', undefined)).toBe('hi')
    expect(injectAttachments('hi', [])).toBe('hi')
  })
})
