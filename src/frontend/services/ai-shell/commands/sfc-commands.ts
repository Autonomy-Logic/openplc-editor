import { isSfcBlockLanguage, type SfcBlockKind } from '../../../../middleware/shared/utils/sfc-layout/blocks'
import { allElements, isSfcChart } from '../../../../middleware/shared/utils/sfc-layout/model'
import type { OpenPLCStore } from '../../../store'
import { createSfcBlock } from '../../../store/slices/sfc/create-block'
import type { ApplyResult } from '../apply-code-text'
import type { ParsedArgs } from './args'
import { built, type BuiltCommand, fromResponse, refuse, sameName, usage } from './command-kit'

const BLOCK_LANGUAGES = 'st|il|ld|fbd'

export const SFC_HELP = [
  `openplc sfc action create <pou> <name> [--language ${BLOCK_LANGUAGES}] (an action block of the SFC POU; a step runs it as N <name>(); default st)`,
  `openplc sfc transition create <pou> <name> [--language ${BLOCK_LANGUAGES}] (a transition block; the chart uses it as TRANSITION <name>(); default st)`,
  'openplc sfc block rename <pou> <name> <new name> (the chart follows the new name)',
  'openplc sfc block remove <pou> <name> (refused while the chart still uses it)',
]

const KIND_LABEL: Record<SfcBlockKind, string> = { action: 'action block', transition: 'transition block' }

/** The places of the chart of `pou` that use block `name`, counted. */
function usesOf(store: OpenPLCStore, pou: string, name: string): number {
  const chart = store.getState().project.data.pous.find((candidate) => candidate.name === pou)?.body.value
  if (!isSfcChart(chart)) return 0
  let uses = 0
  for (const element of allElements(chart)) {
    if (element.kind === 'transition' && element.type === 'block' && sameName(element.condition, name)) uses++
    if (element.kind === 'step') {
      uses += element.actions.filter((action) => action.type === 'block' && sameName(action.text, name)).length
    }
  }
  return uses
}

/** Why `name` is not a block of the SFC POU `pou`, or undefined when it is. */
function notABlockOf(store: OpenPLCStore, pou: string, name: string): string | undefined {
  const state = store.getState()
  const owner = state.project.data.pous.find((candidate) => candidate.name === pou)
  if (!owner) return `POU ${pou} does not exist`
  if (owner.body.language !== 'sfc') return `${pou} is not an SFC POU`
  const block = state.sfcBlocks.find((candidate) => candidate.name === name)
  if (!block || block.pou !== pou) {
    const blocks = state.sfcBlocks.filter((candidate) => candidate.pou === pou).map((candidate) => candidate.name)
    return `${pou} has no block ${name}; its blocks: ${blocks.length > 0 ? blocks.join(', ') : 'none'}`
  }
  return undefined
}

function createBlock(kind: SfcBlockKind, args: ParsedArgs): BuiltCommand {
  const [pou, name] = args.positional
  const language = args.flags.language ?? 'st'
  if (!pou || !name || !isSfcBlockLanguage(language)) {
    return usage(`openplc sfc ${kind} create <pou> <name> [--language ${BLOCK_LANGUAGES}]`)
  }
  return built(`Create ${language.toUpperCase()} ${KIND_LABEL[kind]} ${name} in ${pou}`, (store) =>
    fromResponse(
      createSfcBlock(store.getState(), { kind, name, language, pou }),
      `${KIND_LABEL[kind]} ${name} not created`,
    ),
  )
}

function removeBlock(store: OpenPLCStore, pou: string, name: string): ApplyResult {
  const problem = notABlockOf(store, pou, name)
  if (problem) return refuse(problem)
  const uses = usesOf(store, pou, name)
  if (uses > 0) return refuse(`the chart of ${pou} uses ${name}() in ${uses} place(s); change the chart first`)
  return fromResponse(store.getState().pouActions.delete(name), `${name} not removed`)
}

function renameBlock(store: OpenPLCStore, pou: string, name: string, newName: string): ApplyResult {
  const problem = notABlockOf(store, pou, name)
  if (problem) return refuse(problem)
  return fromResponse(store.getState().pouActions.rename(name, newName), `${name} not renamed`)
}

/** Builds the change command for `openplc sfc <noun> <verb> ...`. */
export function buildSfcCommand(subject: string, args: ParsedArgs): BuiltCommand {
  const [verb, ...positional] = args.positional
  const rest: ParsedArgs = { ...args, positional }
  if ((subject === 'action' || subject === 'transition') && verb === 'create') return createBlock(subject, rest)
  const [pou, name, newName] = positional
  if (subject === 'block' && verb === 'remove' && pou && name) {
    return built(`Remove block ${name} from ${pou}`, (store) => removeBlock(store, pou, name))
  }
  if (subject === 'block' && verb === 'rename' && pou && name && newName) {
    return built(`Rename block ${name} of ${pou} to ${newName}, in the chart too`, (store) =>
      renameBlock(store, pou, name, newName),
    )
  }
  return usage(SFC_HELP.join('\n  '))
}
