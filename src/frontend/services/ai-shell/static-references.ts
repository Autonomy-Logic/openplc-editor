import { HELP_LINES, HELP_TOPICS } from './commands/openplc-command'
import {
  commentsReference,
  debugReference,
  fbdReference,
  ladderReference,
  limitsReference,
  sfcReference,
  unitTestReference,
} from './reference-docs'
import { REFERENCE_ROOT } from './reference-files'

/** Usage of every openplc command, one section per noun, built from the lines the command itself prints. */
export function commandsReference(): string {
  const sections = HELP_TOPICS.map((topic) => {
    const lines = HELP_LINES.filter((line) => line.split(/\s+/)[1] === topic)
    return [`## openplc ${topic}`, '', '```', ...lines, '```', ''].join('\n')
  })
  return ['# openplc commands', '', 'The same text as `openplc help <command>`.', '', ...sections].join('\n')
}

const README = [
  'Facts about this editor build (read-only). Generated from the editor itself, so they match what it accepts.',
  '',
  'commands.md     every openplc command',
  'ladder.md       how a Ladder POU is written as text, with examples',
  'fbd.md          how a Function Block Diagram POU is written as text, with examples',
  'sfc.md          how a Sequential Function Chart POU and its blocks are written as text, with an example',
  'comments.md     where a comment is kept in each kind of code file',
  'unit-tests.md   how tests are written and run',
  'debugging.md    how a debug session is run from the shell: what runs, variable paths, forcing',
  'limits.md       what this editor does not have, and what is left to the user',
  '',
].join('\n')

/** Absolute path → content of the reference files that do not depend on the open project. */
export function staticReferenceFiles(): Map<string, string> {
  return new Map([
    [`${REFERENCE_ROOT}/README`, README],
    [`${REFERENCE_ROOT}/commands.md`, commandsReference()],
    [`${REFERENCE_ROOT}/ladder.md`, ladderReference()],
    [`${REFERENCE_ROOT}/fbd.md`, fbdReference()],
    [`${REFERENCE_ROOT}/sfc.md`, sfcReference()],
    [`${REFERENCE_ROOT}/comments.md`, commentsReference()],
    [`${REFERENCE_ROOT}/unit-tests.md`, unitTestReference()],
    [`${REFERENCE_ROOT}/debugging.md`, debugReference()],
    [`${REFERENCE_ROOT}/limits.md`, limitsReference()],
  ])
}
