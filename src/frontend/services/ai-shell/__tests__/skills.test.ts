// @vitest-environment node
import { createTestStore } from '@root/frontend/store/testing'

import { buildAgentPrompt } from '../agent-prompt'
import { AgentShell } from '../agent-shell'
import { AgentOverlay } from '../overlay'
import { installedSkillBundle, installSkillBundle, readFrontmatter, type SkillBundle, skillIndex } from '../skills'

const skill = (name: string, description: string, body = 'Body.'): string =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${body}\n`

const bundle = (files: Record<string, string>, version = '1.2.0'): SkillBundle => ({
  version,
  files: new Map(Object.entries(files)),
})

const TWO = bundle({
  'structured-text/SKILL.md': skill('structured-text', 'Write and change Structured Text POUs.'),
  'structured-text/references/timers.md': '# Timers\n\nTON, TOF, TP.\n',
  'unit-tests/SKILL.md': skill('unit-tests', 'Write and run unit tests.'),
})

const shellWith = (skills: SkillBundle | undefined) => {
  const store = createTestStore()
  expect(store.getState().pouActions.create({ type: 'program', name: 'main', language: 'st' }).ok).toBe(true)
  return { store, shell: new AgentShell(new AgentOverlay(store), skills ? { skills } : {}) }
}

describe('skill frontmatter', () => {
  it('reads plain, quoted, folded and continued values and skips nested fields', () => {
    const fields = readFrontmatter(
      [
        '---',
        'name: io-mapping',
        'description: >-',
        '  Map local and remote I/O',
        '  to variables.',
        'metadata:',
        '  publish: true',
        'license: "MIT"',
        '---',
        'body',
      ].join('\n'),
    )
    expect(fields.get('name')).toBe('io-mapping')
    expect(fields.get('description')).toBe('Map local and remote I/O to variables.')
    expect(fields.get('license')).toBe('MIT')
    expect(fields.get('publish')).toBeUndefined()
  })

  it('finds no fields in a file without frontmatter', () => {
    expect(readFrontmatter('# Title\n\nname: x\n').size).toBe(0)
  })
})

describe('skill index', () => {
  it('lists the skills in name order with the path the agent reads', () => {
    expect(skillIndex(TWO)).toEqual([
      {
        name: 'structured-text',
        description: 'Write and change Structured Text POUs.',
        path: '/skills/structured-text/SKILL.md',
      },
      { name: 'unit-tests', description: 'Write and run unit tests.', path: '/skills/unit-tests/SKILL.md' },
    ])
  })

  it('leaves out a skill whose name is not its folder or that has no description', () => {
    const odd = bundle({
      'a/SKILL.md': skill('b', 'Wrong folder.'),
      'c/SKILL.md': '---\nname: c\n---\nNo description.\n',
      'd/notes.md': 'not a skill',
    })
    expect(skillIndex(odd)).toEqual([])
  })
})

describe('skills in the agent shell', () => {
  it('serves the bundle read-only under /skills with an index', async () => {
    const { shell } = shellWith(TWO)
    const listed = await shell.run('ls /skills && cat /skills/README')
    expect(listed.stdout).toContain('structured-text')
    expect(listed.stdout).toContain('Agent skills, version 1.2.0')
    expect(listed.stdout).toContain('unit-tests: Write and run unit tests.')
    const body = await shell.run('cat /skills/structured-text/SKILL.md && grep -r TON /skills')
    expect(body.stdout).toContain('# structured-text')
    expect(body.stdout).toContain('/skills/structured-text/references/timers.md')
    const write = await shell.run('echo x > /skills/structured-text/SKILL.md')
    expect(write.exitCode).not.toBe(0)
    expect(write.stderr).toContain('read-only')
    expect((await shell.run('rm -r /skills/unit-tests')).exitCode).not.toBe(0)
    expect((await shell.run('cat /skills/unit-tests/SKILL.md')).stdout).toContain('# unit-tests')
  })

  it('never serves a file whose path leaves the skills folder', async () => {
    const { shell } = shellWith(
      bundle({ '../project/evil.st': 'x', '/tmp/evil': 'x', 'ok/SKILL.md': skill('ok', 'Ok.') }),
    )
    expect((await shell.run('find / -name "evil*"')).stdout.trim()).toBe('')
    expect((await shell.run('ls /skills')).stdout).toContain('ok')
  })

  it('keeps the bundle a shell started with when another is installed', async () => {
    const before = installedSkillBundle()
    try {
      installSkillBundle(TWO)
      const { shell } = shellWith(undefined)
      installSkillBundle(bundle({ 'new/SKILL.md': skill('new', 'New.') }, '2.0.0'))
      expect(shell.skills.version).toBe('1.2.0')
      expect((await shell.run('ls /skills')).stdout).not.toContain('new')
      expect(shellWith(undefined).shell.skills.version).toBe('2.0.0')
    } finally {
      installSkillBundle(before)
    }
  })

  it('serves the commands reference, matching the help the command prints', async () => {
    const { shell } = shellWith(TWO)
    const reference = await shell.run('cat /reference/commands.md')
    expect(reference.stdout).toContain('## openplc server')
    expect(reference.stdout).toContain('openplc pou create <name>')
    expect((await shell.run('echo x >> /reference/commands.md')).exitCode).not.toBe(0)
  })
})

describe('agent prompt', () => {
  it('names the shell, the rules, every installed skill and the open project', () => {
    const { store } = shellWith(TWO)
    const prompt = buildAgentPrompt(store, TWO)
    expect(prompt).toContain('# Your workspace')
    expect(prompt).toContain('# How to work')
    expect(prompt).toContain(
      '- structured-text (/skills/structured-text/SKILL.md): Write and change Structured Text POUs.',
    )
    expect(prompt).toContain('- unit-tests (/skills/unit-tests/SKILL.md)')
    expect(prompt).toContain('- POUs: main (program, st)')
  })

  it('sends the agent to the library commands, and lists the always-on and added libraries with their sizes', () => {
    const { store } = shellWith(TWO)
    const pou = (name: string) => ({
      name,
      type: 'function-block' as const,
      language: 'st' as const,
      body: '',
      documentation: '',
      variables: [],
    })
    const library = (name: string, blocks: string[]) => ({
      name,
      author: '',
      version: '1.0.0',
      stPath: '',
      cPath: '',
      pous: blocks.map(pou),
    })
    const actions = store.getState().libraryActions
    actions.setSystemLibraries([library('standard', ['TON', 'TOF']), library('extra', ['A']), library('idle', ['B'])])
    actions.setBundledLibraryNames(['standard'])
    expect(buildAgentPrompt(store, TWO)).toContain('- Libraries always on: standard (2); added: none')
    actions.setProjectLibraries([{ name: 'extra', version: '1.0.0' }])
    const prompt = buildAgentPrompt(store, TWO)
    expect(prompt).toContain('- Libraries always on: standard (2); added: extra (1)\n')
    expect(prompt).not.toContain('not installed')
    actions.setProjectLibraries([
      { name: 'extra', version: '1.0.0' },
      { name: 'gone', version: '2.0.0' },
    ])
    expect(buildAgentPrompt(store, TWO)).toContain(
      '- Libraries always on: standard (2); added: extra (1); not installed: gone\n',
    )
    expect(prompt).not.toContain('/libraries')
    expect(prompt).toContain('Reach their blocks with `openplc library`')
    expect(prompt).toContain('search the libraries for a block that already')
    expect(prompt).toContain('Never call a library block from memory')
  })

  it('has no skills section when no skill is installed', () => {
    const { store } = shellWith(TWO)
    expect(buildAgentPrompt(store, bundle({}))).not.toContain('# Skills')
  })
})
