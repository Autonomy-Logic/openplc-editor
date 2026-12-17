import { type CustomCommand, defineCommand } from '../../../vendor/just-bash/browser'
import type { AgentOverlay } from '../overlay'
import type { ParsedArgs } from './args'
import { parseArgs } from './args'
import { buildWith, type BuiltCommand, usage } from './command-kit'
import { buildConfigCommand, CONFIG_HELP } from './config-commands'
import { buildDeviceCommand, describeDevice, DEVICE_HELP } from './device-commands'
import { buildElementCommand, ELEMENT_HELP } from './element-commands'
import { buildSettingsCommand, SETTINGS_HELP } from './settings-commands'
import { runTestCommand, TEST_HELP } from './test-command'

const HELP = [
  'Usage:',
  ...[...ELEMENT_HELP, ...CONFIG_HELP, ...DEVICE_HELP, ...SETTINGS_HELP, ...TEST_HELP].map((line) => `  ${line}`),
  '',
].join('\n')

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
    if (!noun || noun === 'help' || noun === '--help') return result(HELP, '', 0)
    if (noun === 'test') {
      await tree.reconcile()
      return runTestCommand(overlay, ctx.fs, ctx.cwd, argv.slice(1))
    }
    const args = parseArgs(rest)
    if (noun === 'device') {
      const answer = describeDevice(await overlay.shadowStore(), verb ?? '')
      if (answer !== undefined) return result(answer, '', 0)
    }
    const built =
      buildSettingsCommand(noun, verb ?? '', args) ??
      buildElementCommand(noun, verb ?? '', args) ??
      buildConfigCommand(noun, verb ?? '', args) ??
      (noun === 'device' ? buildWith(DEVICE_HELP.join('\n  '), () => deviceOrUsage(verb ?? '', args)) : undefined)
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
