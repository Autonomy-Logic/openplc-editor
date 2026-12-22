import type { PLCPou } from '../../../middleware/shared/ports/types'
import {
  SFC_BLOCK_POU_TYPE,
  type SfcBlock,
  type SfcBlockKind,
  type SfcBlockLanguage,
} from '../../../middleware/shared/utils/sfc-layout/blocks'
import { parseSfcChart } from '../../../middleware/shared/utils/sfc-layout/text'
import { getExtensionFromLanguage, getFolderFromPouType } from './pou-file-extensions'
import { extractDocumentation, isGraphicalBodyShape, parseTextualPouFromString } from './pou-text-parser'

/** Block file attribute naming its SFC POU. */
export const SFC_PARENT_ATTRIBUTE = 'sfc_parent'
const PARENT_PRAGMA = /^\s*\{\s*attribute\s+'sfc_parent'\s*:=\s*'([^']*)'\s*\}/i

const BLOCK_KEYWORD: Record<SfcBlockKind, string> = { action: 'ACTION', transition: 'TRANSITION' }

/** SFC POU file: declarations, then chart text. */
export function parseSfcPouFromString(content: string, pouType: string): PLCPou {
  const pou = parseTextualPouFromString(content, 'st', pouType)
  const text = typeof pou.body.value === 'string' ? pou.body.value : ''
  return { ...pou, body: { language: 'sfc', value: parseSfcChart(text) } }
}

/** Block file: `sfc_parent` attribute, then ACTION/TRANSITION around the language body; no declarations. */
export function serializeSfcBlockToString(pou: PLCPou, kind: SfcBlockKind, parent: string): string {
  const documentation = pou.documentation?.trim() ? `(* ${pou.documentation.trim()} *)\n\n` : ''
  const body = typeof pou.body.value === 'string' ? pou.body.value : JSON.stringify(pou.body.value, null, 2)
  const pragma = `{attribute '${SFC_PARENT_ATTRIBUTE}' := '${parent}'}\n`
  return `${documentation}${pragma}${BLOCK_KEYWORD[kind]} ${pou.name}\n\n${body}\n\nEND_${BLOCK_KEYWORD[kind]}`
}

/** Index of the last case-insensitive `keyword` in `text`, measured on `text` itself, or -1. */
function lastKeywordIndex(text: string, keyword: string): number {
  let last = -1
  for (const match of text.matchAll(new RegExp(keyword, 'gi'))) last = match.index
  return last
}

/**
 * The block a block file declares, as the POU that carries it in the project. The body is the text between the header
 * line and the end keyword, without the blank line the writer puts on each side.
 */
export function parseSfcBlockFromString(
  content: string,
  language: SfcBlockLanguage,
): { kind: SfcBlockKind; pou: PLCPou; parent?: string } {
  const { documentation, remainingContent } = extractDocumentation(content)
  const pragma = PARENT_PRAGMA.exec(remainingContent)
  const declaration = pragma ? remainingContent.slice(pragma[0].length) : remainingContent
  const header = /^\s*(ACTION|TRANSITION)\s+(\w+)/i.exec(declaration)
  if (!header) throw new Error('Could not find an ACTION or TRANSITION declaration')
  const kind: SfcBlockKind = header[1].toUpperCase() === 'ACTION' ? 'action' : 'transition'
  const afterHeader = declaration.slice(header[0].length)
  const end = lastKeywordIndex(afterHeader, `END_${BLOCK_KEYWORD[kind]}`)
  if (end === -1) throw new Error(`Could not find END_${BLOCK_KEYWORD[kind]}`)
  const text = afterHeader
    .slice(0, end)
    .replace(/^[ \t]*\r?\n(?:[ \t]*\r?\n)?/, '')
    .replace(/\r?\n(?:[ \t]*\r?\n)?[ \t]*$/, '')

  let value: unknown = text
  if (language === 'ld' || language === 'fbd') {
    value = JSON.parse(text)
    if (!isGraphicalBodyShape(value, language)) throw new Error(`The body is not a ${language.toUpperCase()} diagram`)
  }
  return {
    kind,
    ...(pragma ? { parent: pragma[1] } : {}),
    pou: {
      name: header[2],
      pouType: SFC_BLOCK_POU_TYPE[kind],
      interface: { ...(kind === 'transition' ? { returnType: 'BOOL' } : {}), variables: [] },
      body: { language, value },
      documentation,
      variablesText: '',
    },
  }
}

type NamedPou = Pick<PLCPou, 'name' | 'pouType'>

/** POU save path relative to the project. SFC POU: folder with `<name>.sfc` and its block files. */
export function pouRelativePath(
  pou: NamedPou & { body: Pick<PLCPou['body'], 'language'> },
  pous: readonly NamedPou[],
  blocks: readonly SfcBlock[],
): string {
  const extension = getExtensionFromLanguage(pou.body.language)
  const block = blocks.find((candidate) => candidate.name === pou.name)
  const owner = block ? pous.find((candidate) => candidate.name === block.pou) : undefined
  if (owner) return `pous/${getFolderFromPouType(owner.pouType)}/${owner.name}/${pou.name}${extension}`
  const folder = getFolderFromPouType(pou.pouType)
  return pou.body.language === 'sfc'
    ? `pous/${folder}/${pou.name}/${pou.name}${extension}`
    : `pous/${folder}/${pou.name}${extension}`
}

/** SFC POU folders a save leaves empty: chart deleted, no written file inside. Case-insensitive. */
export function emptiedSfcFolders(deletions: readonly string[], writtenPaths: readonly string[]): string[] {
  const written = writtenPaths.map((path) => path.toLowerCase())
  const folders = new Set<string>()
  for (const path of deletions) {
    const parts = path.split('/')
    if (parts.length !== 4 || parts[0] !== 'pous' || parts[3] !== `${parts[2]}.sfc`) continue
    const folder = parts.slice(0, 3).join('/')
    if (!written.some((candidate) => candidate.startsWith(`${folder.toLowerCase()}/`))) folders.add(folder)
  }
  return [...folders]
}
