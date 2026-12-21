/**
 * `openplc-cli export-text` and `import-text` — a Ladder or FBD POU as its text form.
 *
 * `export-text` prints the POU file with its body as text: one block per rung for Ladder, one line per element for FBD.
 * `import-text` applies such a file as the agent shell applies a POU write, which also updates the blocks of a changed
 * function block in the other diagrams, and writes every project file that changed. Both use the agent shell's
 * converters, so the CLI, the shell and the editor agree on the text.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { applyCodeText, takeApplyNotes } from '@root/frontend/services/ai-shell/apply-code-text'
import { fbdFileText } from '@root/frontend/services/ai-shell/fbd-file'
import { ladderFileText } from '@root/frontend/services/ai-shell/ladder-file'
import { listProjectFiles } from '@root/frontend/services/save-actions'
import type { OpenPLCStore } from '@root/frontend/store'

import { type ParsedArgs, stringFlag } from '../args'
import { ErrorCode, ExitCode } from '../exit-codes'
import { type CliResult, type Reporter } from '../output'
import { loadProject } from '../project/load'

const GRAPHICAL_PATH = /^pous\/[^/]+\/([^/]+)\.(ld|fbd)$/

export async function runPouText(store: OpenPLCStore, args: ParsedArgs, reporter: Reporter): Promise<CliResult> {
  const importing = args.command === 'import-text'
  const [projectPath, pouName, file] = args.positionals
  if (!projectPath || !pouName || (importing && !file)) {
    return reporter.failure(
      {
        code: ErrorCode.MissingArgument,
        message: 'usage: export-text <project> <pou> [--out <file>] | import-text <project> <pou> <file>',
      },
      ExitCode.Usage,
    )
  }

  const loaded = await loadProject(store, projectPath)
  if (!loaded.success) {
    return reporter.failure({ code: ErrorCode.ProjectNotFound, message: loaded.error }, ExitCode.NotFound)
  }
  const pou = store.getState().project.data.pous.find((candidate) => candidate.name === pouName)
  const spec = listProjectFiles(store).find((candidate) => GRAPHICAL_PATH.exec(candidate.path)?.[1] === pouName)
  const language = spec ? GRAPHICAL_PATH.exec(spec.path)?.[2] : undefined
  if (!pou || !spec || (language !== 'ld' && language !== 'fbd')) {
    return reporter.failure(
      { code: ErrorCode.InvalidArgument, message: `${pouName} is not a Ladder or FBD POU of this project` },
      ExitCode.Usage,
    )
  }

  if (!importing) {
    const text =
      language === 'ld'
        ? ladderFileText(store, pouName, pou.pouType, spec.content)
        : fbdFileText(store, pou.pouType, spec.content)
    const out = stringFlag(args, 'out')
    if (out) await writeFile(out, text, 'utf-8')
    return reporter.success({ pou: pouName, path: spec.path, language, ...(out ? { out } : { text }) }, () =>
      out ? `Wrote ${pouName} to ${out}` : text,
    )
  }

  const text = await readFile(file, 'utf-8')
  const before = new Map(listProjectFiles(store).map((saved) => [saved.path, saved.content]))
  const applied = applyCodeText(store, { kind: 'pou', name: pouName, language, editable: true }, text)
  if (!applied.ok) {
    return reporter.failure({ code: ErrorCode.ValueInvalid, message: applied.reason }, ExitCode.Usage)
  }
  const notes = takeApplyNotes(store)
  const written: string[] = []
  for (const changed of listProjectFiles(store)) {
    if (before.get(changed.path) === changed.content) continue
    const target = join(projectPath, changed.path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, changed.content, 'utf-8')
    written.push(changed.path)
  }
  return reporter.success({ pou: pouName, path: spec.path, language, written, notes }, () =>
    [written.length > 0 ? `Updated ${written.join(', ')}` : `${spec.path} unchanged`, ...notes].join('\n'),
  )
}
