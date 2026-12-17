/**
 * `openplc-cli ladder export|import` — a Ladder POU as its text form.
 *
 * `export` prints the POU file with one text block per rung; `import` reads such a file and writes the POU's `.ld`
 * file, converting only the rungs whose text changed. Both use the agent shell's converter, so the CLI, the shell
 * and the editor agree on the text.
 */

import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { ladderFileFromText, ladderFileText } from '@root/frontend/services/ai-shell/ladder-file'
import { listProjectFiles } from '@root/frontend/services/save-actions'
import type { OpenPLCStore } from '@root/frontend/store'

import { type ParsedArgs, stringFlag } from '../args'
import { ErrorCode, ExitCode } from '../exit-codes'
import { type CliResult, type Reporter } from '../output'
import { loadProject } from '../project/load'

const LADDER_PATH = /^pous\/[^/]+\/([^/]+)\.ld$/

export async function runLadder(store: OpenPLCStore, args: ParsedArgs, reporter: Reporter): Promise<CliResult> {
  const verb = args.subcommand
  const [projectPath, pouName, file] = args.positionals
  if ((verb !== 'export' && verb !== 'import') || !projectPath || !pouName || (verb === 'import' && !file)) {
    return reporter.failure(
      {
        code: ErrorCode.MissingArgument,
        message: 'usage: ladder export <project> <pou> [--out <file>] | ladder import <project> <pou> <file>',
      },
      ExitCode.Usage,
    )
  }

  const loaded = await loadProject(store, projectPath)
  if (!loaded.success) {
    return reporter.failure({ code: ErrorCode.ProjectNotFound, message: loaded.error }, ExitCode.NotFound)
  }
  const pou = store.getState().project.data.pous.find((candidate) => candidate.name === pouName)
  const spec = listProjectFiles(store).find((candidate) => LADDER_PATH.exec(candidate.path)?.[1] === pouName)
  if (!pou || !spec) {
    return reporter.failure(
      { code: ErrorCode.InvalidArgument, message: `${pouName} is not a Ladder POU of this project` },
      ExitCode.Usage,
    )
  }

  if (verb === 'export') {
    const text = ladderFileText(store, pouName, pou.pouType, spec.content)
    const out = stringFlag(args, 'out')
    if (out) await writeFile(out, text, 'utf-8')
    return reporter.success({ pou: pouName, path: spec.path, ...(out ? { out } : { text }) }, () =>
      out ? `Wrote ${pouName} to ${out}` : text,
    )
  }

  const text = await readFile(file, 'utf-8')
  const converted = ladderFileFromText(store, pouName, pou.pouType, text, spec.content)
  if (!converted.ok) {
    return reporter.failure({ code: ErrorCode.ValueInvalid, message: converted.reason }, ExitCode.Usage)
  }
  await writeFile(join(projectPath, spec.path), converted.content, 'utf-8')
  return reporter.success({ pou: pouName, path: spec.path }, () => `Updated ${spec.path}`)
}
