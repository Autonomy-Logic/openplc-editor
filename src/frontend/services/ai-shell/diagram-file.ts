import type { PLCPou, PLCVariable } from '../../../middleware/shared/ports/types'
import type { SfcBlock } from '../../../middleware/shared/utils/sfc-layout/blocks'
import type { OpenPLCStore } from '../../store'
import { parseGraphicalPouFromString } from '../../utils/PLC/pou-text-parser'
import { serializeGraphicalPouWithBody } from '../../utils/PLC/pou-text-serializer'
import { parseSfcBlockFromString, pouRelativePath, serializeSfcBlockToString } from '../../utils/PLC/sfc-pou-text'
import { listProjectFiles } from '../save-actions'

/** A Ladder or FBD diagram of the project: a POU, or an action or transition block of an SFC POU. */
export interface DiagramFile {
  pou: PLCPou
  language: 'ld' | 'fbd'
  path: string
  /** The diagram as stored: `{ rungs }` for Ladder, `{ rung }` for FBD. */
  body: unknown
  /** The variables the diagram reads: its own, or, for a block, those of its SFC POU. */
  variables: readonly PLCVariable[]
  block?: SfcBlock
  /** The saved file with `body` as the diagram and everything else as it is. */
  withBody: (body: unknown) => string
}

/** Every Ladder and FBD diagram of `store`, read from its saved file. A file that does not parse is left out. */
export function diagramFiles(store: OpenPLCStore): DiagramFile[] {
  const state = store.getState()
  const pous = state.project.data.pous
  const contents = new Map(listProjectFiles(store).map((spec) => [spec.path, spec.content]))
  const files: DiagramFile[] = []
  for (const pou of pous) {
    const language = pou.body.language
    if (language !== 'ld' && language !== 'fbd') continue
    const path = pouRelativePath(pou, pous, state.sfcBlocks)
    const content = contents.get(path)
    if (content === undefined) continue
    const block = state.sfcBlocks.find((candidate) => candidate.name === pou.name)
    try {
      if (block) {
        const parsed = parseSfcBlockFromString(content, language).pou
        const owner = pous.find((candidate) => candidate.name === block.pou)
        files.push({
          pou,
          language,
          path,
          body: parsed.body.value,
          variables: owner?.interface?.variables ?? [],
          block,
          withBody: (body) =>
            serializeSfcBlockToString({ ...parsed, body: { language, value: body } }, block.kind, block.pou),
        })
      } else {
        const parsed = parseGraphicalPouFromString(content, language, pou.pouType)
        files.push({
          pou,
          language,
          path,
          body: parsed.body.value,
          variables: parsed.interface?.variables ?? [],
          withBody: (body) => serializeGraphicalPouWithBody(parsed, JSON.stringify(body, null, 2)),
        })
      }
    } catch {
      continue
    }
  }
  return files
}

/** The diagram of POU or block `name`, or undefined when it has none. */
export const diagramFileOf = (store: OpenPLCStore, name: string): DiagramFile | undefined =>
  diagramFiles(store).find((file) => file.pou.name === name)
