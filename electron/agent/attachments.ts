/**
 * Port of the old Python `_inject_attachments`: append attached file content
 * (text files, truncated) or a path-only reference (binary files) to the user
 * message before it is persisted in the transcript.
 */
import { readFileSync, statSync } from 'node:fs'
import { extname } from 'node:path'

export type ChatAttachmentInput = {
  name?: string
  path?: string
  type?: string
  tool_groups?: string[]
}

const BINARY_EXTENSIONS = new Set([
  '.tif', '.tiff', '.geotiff', '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.zip', '.tar', '.gz', '.bz2',
  '.7z', '.rar', '.shp', '.shx', '.dbf', '.prj', '.gpkg', '.sqlite', '.db', '.nc', '.hdf',
  '.hdf5', '.h5', '.bin', '.dat', '.exe', '.dll', '.so', '.dylib', '.mp3', '.mp4', '.wav',
  '.avi', '.mov', '.parquet', '.feather', '.arrow',
])

const MAX_FILE_CHARS = 8000
const MAX_TOTAL_CHARS = 24000

function humanSize(bytes: number): string {
  if (bytes > 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024).toFixed(1)} KB`
}

export function injectAttachments(message: string, attachments?: ChatAttachmentInput[] | null): string {
  if (!attachments || attachments.length === 0) return message
  const parts: string[] = [message]
  let totalChars = message.length

  for (const att of attachments) {
    const path = att.path || ''
    const name = att.name || 'unknown'
    if (!path) continue
    if (totalChars >= MAX_TOTAL_CHARS) {
      parts.push(
        `\n\n---\n📎 **Attachment skipped: \`${name}\`**\n` +
        `*(Total attachment size limit reached (${MAX_TOTAL_CHARS} chars))*`,
      )
      continue
    }
    const ext = extname(name).toLowerCase()
    if (BINARY_EXTENSIONS.has(ext)) {
      let sizeStr = 'unknown size'
      try {
        sizeStr = humanSize(statSync(path).size)
      } catch { /* ignore */ }
      const entry =
        `\n\n---\n📎 **Attached binary file: \`${name}\`** (${ext} format, ${sizeStr})\n` +
        `Path: \`${path}\`\n` +
        '*(Binary file — content not shown. Use this path in your code to read/process it.)*'
      totalChars += entry.length
      parts.push(entry)
      continue
    }
    try {
      let content = readFileSync(path, 'utf-8').slice(0, MAX_FILE_CHARS + 100)
      const truncated = content.length > MAX_FILE_CHARS
      if (truncated) content = content.slice(0, MAX_FILE_CHARS) + '\n... [truncated]'
      const truncNote = truncated ? `\n*(Truncated — full file at: \`${path}\`)*` : ''
      let entry = `\n\n---\n📎 **Attached File: \`${name}\`**\nPath: \`${path}\`\n\`\`\`\n${content}\n\`\`\`${truncNote}`
      if (totalChars + entry.length > MAX_TOTAL_CHARS) {
        const allowed = MAX_TOTAL_CHARS - totalChars - 200
        if (allowed > 0) {
          content = content.slice(0, allowed) + '\n... [total limit reached]'
          entry = `\n\n---\n📎 **Attached File: \`${name}\`**\n\`\`\`\n${content}\n\`\`\``
        } else {
          parts.push(
            `\n\n---\n📎 **Attachment skipped: \`${name}\`**\n*(Total attachment size limit reached)*`,
          )
          continue
        }
      }
      totalChars += entry.length
      parts.push(entry)
    } catch (e) {
      parts.push(`\n\n---\n📎 **Attached: \`${name}\`** (failed to read: ${String(e)})`)
    }
  }
  return parts.length > 1 ? parts.join('\n') : message
}
