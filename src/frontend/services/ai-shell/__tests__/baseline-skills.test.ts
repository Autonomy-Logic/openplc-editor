// @vitest-environment node
import { createTestStore } from '@root/frontend/store/testing'

import { AgentShell } from '../agent-shell'
import { AgentOverlay } from '../overlay'
import { BASELINE_SKILLS, skillIndex } from '../skills'

const texts = [...BASELINE_SKILLS.files.entries()]

/** Absolute paths under `root` that the skills name, without trailing punctuation. */
function pathsUnder(root: string): string[] {
  const found = new Set<string>()
  for (const [, text] of texts) {
    for (const match of text.matchAll(new RegExp(`/${root}/[A-Za-z0-9._/-]+`, 'g'))) {
      found.add(match[0].replace(/[.,;:)]+$/, ''))
    }
  }
  return [...found].sort()
}

describe('the skills this editor ships with', () => {
  it('index every skill with a name equal to its folder and a description', () => {
    const index = skillIndex(BASELINE_SKILLS)
    expect(index.length).toBeGreaterThan(0)
    const folders = new Set(texts.filter(([path]) => path.endsWith('/SKILL.md')).map(([path]) => path.split('/')[0]))
    expect(index.map((skill) => skill.name).sort()).toEqual([...folders].sort())
    for (const skill of index) expect(skill.description.length).toBeGreaterThan(20)
  })

  it('name only skill and reference files that this editor serves', async () => {
    const shell = new AgentShell(new AgentOverlay(createTestStore()))
    const missing: string[] = []
    for (const path of [...pathsUnder('skills'), ...pathsUnder('reference')]) {
      if (path.includes('<')) continue
      const result = await shell.run(`test -e ${path}`)
      if (result.exitCode !== 0) missing.push(path)
    }
    expect(missing).toEqual([])
  })

  it('name no file under /libraries, which the shell does not have', () => {
    const naming = texts.filter(([, text]) => /(?<![\w.-])\/libraries(?![\w-])/.test(text)).map(([path]) => path)
    expect(naming).toEqual([])
  })

  it('name only openplc commands that this editor has', async () => {
    const shell = new AgentShell(new AgentOverlay(createTestStore()))
    const help = (await shell.run('openplc help')).stdout
    const known = new Set([...help.matchAll(/^\s*openplc ([a-z-]+)/gm)].map((match) => match[1]))
    known.add('help')
    const unknown = new Set<string>()
    for (const [, text] of texts) {
      for (const match of text.matchAll(/`openplc ([a-z-]+)/g)) {
        if (!known.has(match[1])) unknown.add(match[1])
      }
    }
    expect([...unknown]).toEqual([])
  })
})
