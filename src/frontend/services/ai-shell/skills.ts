import { BASELINE_SKILL_FILES, BASELINE_SKILLS_VERSION } from './baseline-skills'

/** Read-only folder holding the installed agent skills, one folder per skill. */
export const SKILLS_ROOT = '/skills'

/** A release of the agent's skills: every file by its path inside the release, `<skill>/SKILL.md` first of all. */
export interface SkillBundle {
  version: string
  files: ReadonlyMap<string, string>
}

export interface SkillEntry {
  name: string
  description: string
  /** Absolute path of the skill's `SKILL.md` in the agent's filesystem. */
  path: string
}

/** The skills this editor build ships with, used until a newer release is installed. */
export const BASELINE_SKILLS: SkillBundle = { version: BASELINE_SKILLS_VERSION, files: new Map(BASELINE_SKILL_FILES) }

let installed: SkillBundle = BASELINE_SKILLS

/** Makes `bundle` the skills new agent sessions start with; a running session keeps the one it started with. */
export function installSkillBundle(bundle: SkillBundle): void {
  installed = bundle
}

export const installedSkillBundle = (): SkillBundle => installed

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/
const KEY_LINE = /^([A-Za-z][\w-]*):(?:\s+(.*)|\s*)$/

const unquote = (value: string): string => {
  const trimmed = value.trim()
  const quoted = /^(['"])([\s\S]*)\1$/.exec(trimmed)
  return quoted ? quoted[2] : trimmed
}

/** Top-level string fields of a skill's frontmatter; nested fields are skipped. */
export function readFrontmatter(markdown: string): Map<string, string> {
  const fields = new Map<string, string>()
  const block = FRONTMATTER.exec(markdown)?.[1]
  if (block === undefined) return fields
  let key: string | undefined
  let parts: string[] = []
  const flush = (): void => {
    if (key !== undefined) fields.set(key, unquote(parts.join(' ')))
    key = undefined
    parts = []
  }
  for (const line of block.split(/\r?\n/)) {
    const top = /^\S/.test(line) ? KEY_LINE.exec(line) : null
    if (top) {
      flush()
      key = top[1]
      const value = (top[2] ?? '').trim()
      if (value !== '' && !/^[>|][+-]?$/.test(value)) parts.push(value)
    } else if (key !== undefined && line.trim() !== '') {
      parts.push(line.trim())
    }
  }
  flush()
  return fields
}

/** The skills of `bundle` that declare a name and a description, in name order. */
export function skillIndex(bundle: SkillBundle): SkillEntry[] {
  const entries: SkillEntry[] = []
  for (const [path, content] of bundle.files) {
    const folder = /^([^/]+)\/SKILL\.md$/.exec(path)?.[1]
    if (folder === undefined) continue
    const fields = readFrontmatter(content)
    const name = fields.get('name')
    const description = fields.get('description')
    if (!name || !description || name !== folder) continue
    entries.push({ name, description, path: `${SKILLS_ROOT}/${path}` })
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name))
}

const isSafePath = (path: string): boolean =>
  path !== '' && !path.startsWith('/') && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')

/** Absolute path → content of every file of `bundle`, plus an index the agent can list. */
export function skillFiles(bundle: SkillBundle): Map<string, string> {
  const files = new Map<string, string>()
  for (const [path, content] of bundle.files) {
    if (isSafePath(path)) files.set(`${SKILLS_ROOT}/${path}`, content)
  }
  const index = skillIndex(bundle)
  files.set(
    `${SKILLS_ROOT}/README`,
    [
      `Agent skills, version ${bundle.version} (read-only).`,
      'Read a skill before working in its area: cat /skills/<name>/SKILL.md',
      '',
      ...(index.length === 0 ? ['No skills are installed.'] : index.map((s) => `${s.name}: ${s.description}`)),
      '',
    ].join('\n'),
  )
  return files
}
