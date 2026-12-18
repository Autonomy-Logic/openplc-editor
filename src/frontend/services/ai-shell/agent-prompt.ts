import type { OpenPLCStore } from '../../store'
import { PROJECT_ROOT, SCRATCH_ROOT, TESTS_ROOT } from './project-fs'
import { LIBRARIES_ROOT, PACKAGES_ROOT, REFERENCE_ROOT } from './reference-files'
import { type SkillBundle, skillIndex, SKILLS_ROOT } from './skills'

const SHELL = [
  '# Your workspace',
  '',
  'You work on an OpenPLC project through one tool, `shell`: a bash shell running inside the editor the user has open.',
  'It is an emulated shell over a virtual filesystem. There is no network, no package manager, no Python or Node, and',
  'no host files. The usual text tools work: ls, cat, grep, sed, awk, head, tail, find, diff, wc, sort, jq, printf.',
  '',
  `- \`${PROJECT_ROOT}\`: the project as files. Code is text you edit directly: POUs under pous/ (.st .il .ld .fbd`,
  '  .py .cpp), data types under datatypes/ (.dt), HMI screens and widgets under hmi/ (.st), global variables under',
  '  globals/ (.var, .gvl).',
  '- Configuration files (project.json, devices/**, hmi/settings.json) are read-only. Change them with `openplc`',
  '  commands. Creating, deleting and renaming anything in the project is also done with `openplc` commands.',
  `- \`${LIBRARIES_ROOT}\`: the libraries the project can use. \`${PACKAGES_ROOT}\`: the selected board's vendor package.`,
  `- \`${REFERENCE_ROOT}\`: facts about this editor build (commands, text forms, schemas). \`${SKILLS_ROOT}\`: how to do`,
  '  each kind of work well.',
  `- \`${TESTS_ROOT}\`: your unit tests. They never enter the project.`,
  `- \`${SCRATCH_ROOT}\`: your scratchpad. Throwaway POUs and tests you write there run with \`openplc scratch test\` on`,
  "  a copy of the project, so you can try a library block or a construct without touching the user's code.",
  '- `openplc help` lists every command; `openplc help <command>` shows one.',
  '',
  'Nothing you do changes the project straight away. Every change waits for the user, who sees it as a diff in the',
  'editor and accepts or rejects it. You see the project with your pending changes applied.',
].join('\n')

const RULES = [
  '# How to work',
  '',
  '- Read before you write. Read a file before changing it, and read the skill for the area before working in it.',
  '- Do not guess a command, a syntax or a block name. Look it up: `openplc help`, the reference files, the library',
  '  signatures. A guess that happens to be accepted can still be wrong.',
  '- A refused write or command tells you why on stderr. Fix the cause; do not work around it.',
  '- Do not reason about how something behaves when you can observe it. `openplc pou st <name>` shows what a diagram',
  '  compiles to. A small experiment in the scratchpad shows what a library block, an operator or a construct does.',
  '  Run one before you tell the user that code is wrong or might misbehave.',
  '- Verify your work. After a change to logic, write unit tests in the tests folder and run `openplc test`. Python and',
  '  C++ blocks cannot be unit tested: say so, and say they need a debug session on the simulator or on hardware.',
  '- Check that the project still compiles before you report: `openplc build --check`.',
  '- Keep to what was asked. Do not rename, reformat or reorganise what the request did not mention.',
  '- When the request is ambiguous in a way that changes what you would build, ask before building.',
  '- Report plainly: what you changed, which tests ran and their result, and anything you could not verify. Never say',
  '  that something works when you did not run it.',
].join('\n')

function skillsSection(bundle: SkillBundle): string {
  const index = skillIndex(bundle)
  if (index.length === 0) return ''
  return [
    '# Skills',
    '',
    'Before working in an area, load its skill with `cat <path>` and follow it. A skill may point to more files in',
    'its folder; read them when it says to.',
    '',
    ...index.map((skill) => `- ${skill.name} (${skill.path}): ${skill.description}`),
  ].join('\n')
}

const count = (items: readonly unknown[] | undefined, one: string, many: string): string =>
  `${items?.length ?? 0} ${(items?.length ?? 0) === 1 ? one : many}`

const MAX_LISTED = 40

const listed = (names: string[]): string =>
  names.length <= MAX_LISTED
    ? names.join(', ')
    : `${names.slice(0, MAX_LISTED).join(', ')} and ${names.length - MAX_LISTED} more`

/** A short description of the open project, so the agent starts oriented without listing every folder. */
export function projectSummary(store: OpenPLCStore): string {
  const state = store.getState()
  const data = state.project.data
  const pous = data.pous.map((pou) => `${pou.name} (${pou.pouType}, ${pou.body.language})`)
  const lines = [
    '# The open project',
    '',
    `- Name: ${state.project.meta.name || 'unnamed'}`,
    `- Board: ${state.deviceDefinitions.configuration.deviceBoard || 'none selected'}`,
    `- POUs: ${pous.length === 0 ? 'none' : listed(pous)}`,
    `- Data types: ${listed(data.dataTypes.map((type) => type.name)) || 'none'}`,
    `- Tasks: ${listed(data.configurations.resource.tasks.map((task) => task.name)) || 'none'}`,
    `- Servers: ${listed((data.servers ?? []).map((server) => `${server.name} (${server.protocol})`)) || 'none'}`,
    `- Remote devices: ${listed((data.remoteDevices ?? []).map((device) => `${device.name} (${device.protocol})`)) || 'none'}`,
    `- Libraries: ${listed((data.libraries ?? []).map((library) => library.name)) || 'none added'}`,
    `- ${count(data.configurations.resource.globalVariables, 'resource global variable', 'resource global variables')}`,
  ]
  return lines.join('\n')
}

/**
 * The part of the agent's system prompt this editor build owns: the shell it offers, the working rules, the index of
 * the installed skills and a summary of the open project.
 */
export function buildAgentPrompt(store: OpenPLCStore, bundle: SkillBundle): string {
  return [SHELL, RULES, skillsSection(bundle), projectSummary(store)].filter((part) => part !== '').join('\n\n')
}
