import type { OpenPLCStore } from '../../../store'
import { type CustomCommand, defineCommand } from '../../../vendor/just-bash/browser'
import type { AgentOverlay } from '../overlay'
import type { ParsedArgs } from './args'
import { parseArgs } from './args'
import { buildWith, type BuiltCommand, usage } from './command-kit'
import { buildConfigCommand, CONFIG_HELP } from './config-commands'
import { DEBUG_HELP, runDebugCommand } from './debug-command'
import { buildDeviceCommand, describeDevice, DEVICE_HELP } from './device-commands'
import { buildElementCommand, ELEMENT_HELP } from './element-commands'
import { ETHERCAT_HELP, ethercatCommand } from './ethercat-commands'
import { HMI_CHECK_HELP, runHmiCheckCommand } from './hmi-check-command'
import { buildIoCommand, buildPinCommand, describeIo, describePins, IO_HELP, PIN_HELP } from './io-commands'
import { LIBRARY_QUERY_VERBS, runLibraryQuery } from './library-catalog'
import { buildLibraryCommand, LIBRARY_HELP } from './library-commands'
import { buildOpcUaCommand, describeOpcUa, OPCUA_HELP } from './opcua-commands'
import { POU_LAYOUT_HELP, POU_LAYOUT_VERBS, runPouLayoutCommand } from './pou-layout-commands'
import { POU_ST_HELP, runPouStCommand } from './pou-st-command'
import { runScratchCommand, SCRATCH_HELP } from './scratch-command'
import { buildSettingsCommand, SETTINGS_HELP } from './settings-commands'
import { BUILD_HELP, runBuildCommand, runTestCommand, TEST_HELP } from './test-command'

/** Every usage line of the command, in the order the full help prints them. */
export const HELP_LINES: readonly string[] = [
  ...ELEMENT_HELP,
  ...CONFIG_HELP,
  ...OPCUA_HELP,
  ...ETHERCAT_HELP.slice(1),
  ...LIBRARY_HELP,
  ...PIN_HELP,
  ...IO_HELP,
  ...DEVICE_HELP,
  ...SETTINGS_HELP,
  ...HMI_CHECK_HELP,
  ...POU_ST_HELP,
  ...POU_LAYOUT_HELP,
  ...SCRATCH_HELP,
  ...TEST_HELP,
  ...BUILD_HELP,
  ...DEBUG_HELP,
].map((line) => (line.startsWith('openplc ') ? line : `openplc ${line}`))

const topicOf = (line: string): string => line.split(/\s+/)[1] ?? ''

/** The nouns `openplc help <noun>` accepts. */
export const HELP_TOPICS: readonly string[] = [...new Set(HELP_LINES.map(topicOf))]

const HELP = [
  'Usage:',
  ...HELP_LINES.map((line) => `  ${line}`),
  '',
  `One command: openplc help <${HELP_TOPICS.join('|')}>`,
  '',
].join('\n')

/** The usage lines of one noun, or undefined when no command has that noun. */
export function helpFor(topic: string): string | undefined {
  const lines = HELP_LINES.filter((line) => topicOf(line) === topic)
  return lines.length === 0 ? undefined : ['Usage:', ...lines.map((line) => `  ${line}`), ''].join('\n')
}

const wantsHelp = (argv: readonly string[]): boolean => argv.includes('--help') || argv.includes('-h')

/** Answers a question about the project as the agent sees it; undefined when the verb is not a question. */
type Reader = (store: OpenPLCStore, verb: string, args: ParsedArgs) => string | undefined

const READERS: Record<string, Reader | undefined> = {
  device: describeDevice,
  pin: describePins,
  io: describeIo,
  server: describeOpcUa,
}

const withHelp =
  (help: readonly string[], build: (verb: string, args: ParsedArgs) => BuiltCommand) =>
  (verb: string, args: ParsedArgs): BuiltCommand =>
    buildWith(help.join('\n  '), () => build(verb, args))

const EXTRA: Record<string, ((verb: string, args: ParsedArgs) => BuiltCommand) | undefined> = {
  library: withHelp(LIBRARY_HELP, buildLibraryCommand),
  pin: withHelp(PIN_HELP, buildPinCommand),
  io: withHelp(IO_HELP, buildIoCommand),
}

const result = (stdout: string, stderr: string, exitCode: number) => ({ stdout, stderr, exitCode })

export interface ProjectTree {
  /** Validates the project files changed so far in the running script. */
  reconcile: () => Promise<void>
  /** Rewrites the project tree from the overlay. */
  sync: () => Promise<void>
}

/**
 * The `openplc` shell command: every change to the project's structure and configuration goes
 * through it, on the editor's own code paths. A change lands in the overlay, pending review.
 */
export function createOpenplcCommand(overlay: AgentOverlay, tree: ProjectTree): CustomCommand {
  return defineCommand('openplc', async (argv, ctx) => {
    const [noun, verb, ...rest] = argv
    if (!noun || noun === '--help' || noun === '-h') return result(HELP, '', 0)
    if (noun === 'help' || wantsHelp(argv) || verb === 'help') {
      const topic = noun === 'help' ? verb : noun
      if (!topic || topic.startsWith('-')) return result(HELP, '', 0)
      const lines = helpFor(topic)
      return lines === undefined
        ? result('', `openplc: no command '${topic}'; commands: ${HELP_TOPICS.join(', ')}\n`, 2)
        : result(lines, '', 0)
    }
    if (noun === 'build') {
      await tree.reconcile()
      return runBuildCommand(overlay, argv.slice(1))
    }
    if (noun === 'hmi' && verb === 'check') {
      await tree.reconcile()
      return runHmiCheckCommand(await overlay.shadowStore(), rest)
    }
    if (noun === 'pou' && verb === 'st') {
      await tree.reconcile()
      return runPouStCommand(await overlay.shadowStore(), rest)
    }
    if (noun === 'pou' && verb !== undefined && POU_LAYOUT_VERBS.includes(verb)) {
      await tree.reconcile()
      return runPouLayoutCommand(overlay, () => tree.sync(), verb, rest)
    }
    if (noun === 'scratch') {
      await tree.reconcile()
      return runScratchCommand(overlay, ctx.fs, ctx.cwd, argv.slice(1))
    }
    if (noun === 'debug') {
      await tree.reconcile()
      return runDebugCommand(overlay, argv.slice(1))
    }
    if (noun === 'test') {
      await tree.reconcile()
      return runTestCommand(overlay, ctx.fs, ctx.cwd, argv.slice(1))
    }
    if (noun === 'library' && verb !== undefined && LIBRARY_QUERY_VERBS.includes(verb)) {
      await tree.reconcile()
      const answer = runLibraryQuery(await overlay.shadowStore(), verb, rest)
      if (answer !== undefined) return answer
    }
    const args = parseArgs(rest)
    const describe = READERS[noun]
    if (describe) {
      await tree.reconcile()
      const answer = describe(await overlay.shadowStore(), verb ?? '', args)
      if (answer !== undefined) return result(answer, '', 0)
    }
    let built: BuiltCommand | undefined
    if (noun === 'ethercat') {
      await tree.reconcile()
      const outcome = await ethercatCommand(await overlay.shadowStore(), verb ?? '', args)
      if ('text' in outcome) return result(outcome.text, '', 0)
      built = outcome
    } else {
      built =
        buildSettingsCommand(noun, verb ?? '', args) ??
        buildOpcUaCommand(noun, verb ?? '', args) ??
        buildElementCommand(noun, verb ?? '', args) ??
        buildConfigCommand(noun, verb ?? '', args) ??
        (noun === 'device' ? buildWith(DEVICE_HELP.join('\n  '), () => deviceOrUsage(verb ?? '', args)) : undefined) ??
        EXTRA[noun]?.(verb ?? '', args)
    }
    if (!built) return result('', `openplc: unknown command '${noun}'\n${HELP}`, 2)
    if (!built.ok) return result('', `usage: ${built.usage}\n`, 2)
    await tree.reconcile()
    const applied = await overlay.runCommand(built.command)
    if (!applied.ok) return result('', `openplc: ${applied.reason}\n`, 1)
    await tree.sync()
    return result(`${built.command.summary} (pending review)\n`, '', 0)
  })
}

const deviceOrUsage = (verb: string, args: ParsedArgs): BuiltCommand =>
  buildDeviceCommand(verb, args) ?? usage(DEVICE_HELP.join('\n  '))
