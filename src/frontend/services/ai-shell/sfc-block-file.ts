import type { PLCVariable } from '../../../middleware/shared/ports/types'
import type { SfcBlock } from '../../../middleware/shared/utils/sfc-layout/blocks'
import type { OpenPLCStore } from '../../store'
import { parseSfcBlockFromString, serializeSfcBlockToString } from '../../utils/PLC/sfc-pou-text'
import { fbdBodyFromText, fbdBodyText } from './fbd-file'
import { ladderBodyFromText, ladderBodyText } from './ladder-file'

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** The variables a block's diagram reads: those of its SFC POU. */
const variablesOf = (store: OpenPLCStore, block: SfcBlock): readonly PLCVariable[] =>
  store.getState().project.data.pous.find((pou) => pou.name === block.pou)?.interface?.variables ?? []

/**
 * A Ladder or FBD action or transition block as the agent reads it: the block's frame, with the diagram in its text
 * form, read against the variables of its SFC POU. The saved file when it does not parse.
 */
export function sfcBlockFileText(store: OpenPLCStore, block: SfcBlock, saved: string): string {
  if (block.language !== 'ld' && block.language !== 'fbd') return saved
  let parsed
  try {
    parsed = parseSfcBlockFromString(saved, block.language).pou
  } catch {
    return saved
  }
  const variables = variablesOf(store, block)
  const body =
    block.language === 'ld'
      ? ladderBodyText(store, block.name, variables, parsed.body.value)
      : fbdBodyText(store, variables, parsed.body.value)
  return serializeSfcBlockToString(
    { ...parsed, body: { language: block.language, value: body } },
    block.kind,
    block.pou,
  )
}

/**
 * The block file for the agent's text of a Ladder or FBD block, against the live file `saved`: the body converted with
 * the Ladder or FBD text rules, the frame as written. `notes` tells what the FBD layout could not do as asked.
 */
export function sfcBlockFileFromText(
  store: OpenPLCStore,
  block: SfcBlock,
  text: string,
  saved: string,
): { ok: true; content: string; notes: string[] } | { ok: false; reason: string } {
  const language = block.language
  if (language !== 'ld' && language !== 'fbd') return { ok: false, reason: `${block.name} is not a diagram` }
  let live
  let written
  try {
    live = parseSfcBlockFromString(saved, language).pou
    written = parseSfcBlockFromString(text, 'st').pou
  } catch (error) {
    return { ok: false, reason: errorText(error) }
  }
  const bodyText = typeof written.body.value === 'string' ? written.body.value : ''
  const at = bodyText === '' ? -1 : text.indexOf(bodyText)
  const variables = variablesOf(store, block)
  const body = {
    text: bodyText,
    line: at === -1 ? 1 : text.slice(0, at).split('\n').length,
    variables,
    live: live.body.value,
    liveVariables: variables,
  }
  const converted =
    language === 'ld'
      ? { ...ladderBodyFromText(store, block.name, body), notes: [] }
      : fbdBodyFromText(store, block.name, body)
  if (!converted.ok) return { ok: false, reason: converted.reason }
  const pou = { ...live, documentation: written.documentation, body: { language, value: converted.body } }
  return {
    ok: true,
    content: serializeSfcBlockToString(pou, block.kind, block.pou),
    notes: converted.notes,
  }
}
