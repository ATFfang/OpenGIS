/**
 * Pi-native skill discovery for the TypeScript agent host.
 *
 * Replaces the old `load_skill` tool: skills are discovered with
 * `@earendil-works/pi-coding-agent`'s `loadSkillsFromDir`, formatted into the
 * system prompt with Pi's own `formatSkillsForPrompt` (Agent Skills standard),
 * and the model reads the relevant SKILL.md with the normal `read_file` tool.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import {
  formatSkillsForPrompt,
  loadSkillsFromDir,
  type Skill,
} from '@earendil-works/pi-coding-agent'

export type SkillRoot = { dir: string; source: string }

function readSourcePaths(path: string): string[] {
  try {
    const data = JSON.parse(readFileSync(path, 'utf-8'))
    if (data && typeof data === 'object') {
      let raw = (data as { paths?: unknown }).paths
      if (raw === undefined && data.skills && typeof data.skills === 'object') {
        raw = (data.skills as { paths?: unknown }).paths
      }
      if (Array.isArray(raw)) return raw.map((v) => String(v).trim()).filter(Boolean)
    }
  } catch {
    /* missing or malformed source file is fine */
  }
  return []
}

/** Same discovery locations as the old Python UserSkillDiscovery. */
export function skillRoots(workspace: string | null, builtinSkillsDir?: string): SkillRoot[] {
  const roots: SkillRoot[] = []
  if (builtinSkillsDir) roots.push({ dir: builtinSkillsDir, source: 'builtin' })
  const home = homedir()
  roots.push({ dir: join(home, '.opengis', 'skills'), source: 'global' })
  const envPaths = process.env.OPENGIS_SKILL_PATHS || ''
  for (const raw of envPaths.split(process.platform === 'win32' ? ';' : ':')) {
    const item = raw.trim()
    if (item) roots.push({ dir: resolve(item.replace(/^~(?=$|[/\\])/, home)), source: 'env' })
  }
  for (const item of readSourcePaths(join(home, '.opengis', 'skill-sources.json'))) {
    roots.push({ dir: resolve(item.replace(/^~(?=$|[/\\])/, home)), source: 'global-source' })
  }
  if (workspace) {
    const ws = resolve(workspace)
    for (const item of readSourcePaths(join(ws, '.opengis', 'skill-sources.json'))) {
      roots.push({
        dir: isAbsolute(item) ? item : resolve(ws, item),
        source: 'workspace-source',
      })
    }
    roots.push({ dir: join(ws, '.agents', 'skills'), source: 'workspace-agents' })
    roots.push({ dir: join(ws, '.opengis', 'skills'), source: 'workspace' })
    roots.push({ dir: join(ws, 'skills'), source: 'workspace' })
  }
  return roots
}

export function discoverSkills(workspace: string | null, builtinSkillsDir?: string): Skill[] {
  const found = new Map<string, Skill>()
  for (const root of skillRoots(workspace, builtinSkillsDir)) {
    if (!existsSync(root.dir)) continue
    try {
      const { skills } = loadSkillsFromDir({ dir: root.dir, source: root.source })
      for (const skill of skills) found.set(skill.name, skill) // later roots override
    } catch {
      /* a broken skill directory must not break the whole agent */
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * System-prompt section for available skills. Uses Pi's formatter verbatim and
 * points the "load a skill's file" instruction at OpenGIS's `read_file` tool.
 */
export function skillsSystemPrompt(skills: Skill[]): string {
  if (skills.length === 0) return ''
  const formatted = formatSkillsForPrompt(skills, 'indirect')
  return (
    '\n\n' +
    formatted.replace(
      'Load a skill\'s file when the task matches its description.',
      'Use the read_file tool to load a skill\'s file when the task matches its description.',
    )
  )
}

export function skillsPromptForWorkspace(workspace: string | null, builtinSkillsDir?: string): string {
  return skillsSystemPrompt(discoverSkills(workspace, builtinSkillsDir))
}

/** `/skill:name args` → the Agent Skills `<skill>` block (same as Pi AgentSession). */
export function expandSkillCommand(text: string, skills: Skill[]): string {
  if (!text.startsWith('/skill:')) return text
  const rest = text.slice(7)
  const spaceIndex = rest.indexOf(' ')
  const name = spaceIndex === -1 ? rest : rest.slice(0, spaceIndex)
  const args = spaceIndex === -1 ? '' : rest.slice(spaceIndex + 1)
  const skill = skills.find((s) => s.name === name)
  if (!skill) return text
  try {
    const raw = readFileSync(skill.filePath, 'utf-8')
    const body = raw.startsWith('---') ? raw.replace(/^---[\s\S]*?\n---\s*\n?/, '') : raw
    const block = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`
    return args ? `${block}\n\n${args}` : block
  } catch {
    return text
  }
}
