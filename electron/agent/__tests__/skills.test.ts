import { describe, it, expect } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { discoverSkills, expandSkillCommand, skillsSystemPrompt } from '../skills.ts'

function skill(dir: string, name: string, description: string) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nDo the thing.\n`,
    'utf8',
  )
}

describe('Pi-native skills (T5 follow-up)', () => {
  it('discovers workspace skills and formats the Agent Skills prompt', () => {
    const ws = mkdtempSync(join(tmpdir(), 'opengis-skill-'))
    try {
      skill(join(ws, '.opengis', 'skills', 'vector-check'), 'vector-check', 'Check vector datasets for CRS issues.')
      skill(join(ws, 'skills', 'report'), 'report', 'Write GIS reports.')
      const skills = discoverSkills(ws)
      expect(skills.map((s) => s.name)).toContain('vector-check')
      expect(skills.map((s) => s.name)).toContain('report')
      const prompt = skillsSystemPrompt(skills)
      expect(prompt).toContain('<available_skills>')
      expect(prompt).toContain('vector-check')
      expect(prompt).toContain('read_file')
      // Pi's standard skill location markup.
      expect(prompt).toContain('SKILL.md')
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  })

  it('expands /skill:name commands to a skill block', () => {
    const ws = mkdtempSync(join(tmpdir(), 'opengis-skill-'))
    try {
      skill(join(ws, '.opengis', 'skills', 'demo'), 'demo', 'Demo skill')
      const skills = discoverSkills(ws)
      const expanded = expandSkillCommand('/skill:demo do X', skills)
      expect(expanded).toContain('<skill name="demo"')
      expect(expanded).toContain('Do the thing.')
      expect(expanded).toContain('do X')
      // Unknown command passes through untouched.
      expect(expandSkillCommand('/skill:nope do X', skills)).toBe('/skill:nope do X')
      expect(expandSkillCommand('plain text', skills)).toBe('plain text')
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  })

  it('returns an empty prompt when there are no skills', () => {
    const ws = mkdtempSync(join(tmpdir(), 'opengis-skill-'))
    try {
      // No global/builtin discovery: point HOME-like paths away via a workspace
      // with no skill dirs and no builtin dir argument.
      expect(skillsSystemPrompt([])).toBe('')
      const listed = discoverSkills(ws)
      // Environment may have user-level skills installed; we only assert the
      // formatter's empty-input behaviour here.
      expect(Array.isArray(listed)).toBe(true)
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  })
})
