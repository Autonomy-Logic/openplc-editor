import { HELP_LINES, HELP_TOPICS } from './commands/openplc-command'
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
  'commands.md   every openplc command',
  '',
].join('\n')

/** Absolute path → content of the reference files that do not depend on the open project. */
export function staticReferenceFiles(): Map<string, string> {
  return new Map([
    [`${REFERENCE_ROOT}/README`, README],
    [`${REFERENCE_ROOT}/commands.md`, commandsReference()],
  ])
}
