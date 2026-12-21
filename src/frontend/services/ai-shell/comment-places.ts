import { keptDataTypeCommentStarts } from '../../utils/PLC/data-type-declarations'
import { extractDocumentation, POU_END_KEYWORDS, POU_TYPE_KEYWORDS } from '../../utils/PLC/pou-text-parser'
import {
  blankTrivia,
  blockCommentEnd,
  parseVariableDeclarations,
  stringLiteralEnd,
} from '../../utils/PLC/variable-declarations'

/** A comment of IEC text: `(* ... *)`, nested ones counted, or `//` to the end of the line. */
interface Comment {
  start: number
  /** 1-based line of the comment's first character. */
  line: number
}

/** Every comment of `source` outside string literals. An unclosed `(*` is left to the parsers to report. */
function commentsOf(source: string): Comment[] {
  const comments: Comment[] = []
  let line = 1
  let index = 0
  const advance = (to: number): void => {
    for (let at = index; at < to && at < source.length; at++) if (source[at] === '\n') line += 1
    index = to
  }
  while (index < source.length) {
    if (source.startsWith('(*', index)) {
      const close = blockCommentEnd(source, index)
      if (close === -1) break
      comments.push({ start: index, line })
      advance(close)
      continue
    }
    if (source.startsWith('//', index)) {
      comments.push({ start: index, line })
      const newline = source.indexOf('\n', index)
      advance(newline === -1 ? source.length : newline)
      continue
    }
    const char = source[index]
    advance(char === "'" || char === '"' ? stringLiteralEnd(source, index) : index + 1)
  }
  return comments
}

/** The refusal for the comments not kept: the first one in full, the lines of the others. */
function refusal(misplaced: Array<{ line: number; message: string }>): string | undefined {
  if (misplaced.length === 0) return undefined
  const [first, ...rest] = misplaced
  const lines = rest.map((m) => m.line).join(', ')
  const more = rest.length === 0 ? '' : ` (also not kept: the comment${rest.length === 1 ? '' : 's'} on line ${lines})`
  return `line ${first.line}: ${first.message}${more}`
}

const VAR_KEYWORD = /^(?:VAR_INPUT|VAR_OUTPUT|VAR_IN_OUT|VAR_EXTERNAL|VAR_TEMP|VAR_GLOBAL|VAR)\b/i

/** Where a comment can go instead, by the POU's language. */
const keptPlaces = (language: string): string => {
  if (language === 'ld') return 'in a rung header (RUNG id "comment") or on a variable declaration'
  if (language === 'fbd') return 'in a COMMENT element or on a variable declaration'
  if (language === 'sfc') return 'inside inline code { ... } or a condition of the chart, or on a variable declaration'
  return 'in the body or on a variable declaration'
}

/**
 * Why a POU file holds a comment the editor does not keep, or undefined. Kept: one `(* ... *)` description
 * above the header, the VAR blocks and the body. Not kept: other comments above the header, comments on the
 * header line or before the first VAR block, and comments after the END keyword. A Ladder or FBD body is left
 * to its own parser; the end of a Python or C++ body is not IEC text and is not read.
 */
export function misplacedPouComment(content: string, pouType: string, language: string): string | undefined {
  const keyword = POU_TYPE_KEYWORDS[pouType]
  const endKeyword = POU_END_KEYWORDS[pouType]
  if (!keyword || !endKeyword) return undefined
  const blanked = blankTrivia(content)
  const documentationEnd = content.length - extractDocumentation(content).remainingContent.length
  const header = new RegExp(`^\\s*(${keyword})\\s+\\w+(?:\\s*:\\s*\\w+)?`, 'i').exec(blanked.slice(documentationEnd))
  if (!header) return undefined
  const headerStart = documentationEnd + header[0].search(/\S/)
  const headerEnd = documentationEnd + header[0].length
  const afterHeader = blanked.slice(headerEnd)
  const firstToken = afterHeader.search(/\S/)
  const varStart = firstToken !== -1 && VAR_KEYWORD.test(afterHeader.slice(firstToken)) ? headerEnd + firstToken : -1
  const headerLineEnd = content.indexOf('\n', headerEnd)

  const ends = [...blanked.matchAll(new RegExp(`\\b${endKeyword}\\b`, 'gi'))]
  const lastEnd = ends[ends.length - 1]
  const textBody =
    language === 'st' || language === 'il' || language === 'ld' || language === 'fbd' || language === 'sfc'
  const endIndex = textBody && lastEnd?.index !== undefined ? lastEnd.index : -1

  const where = keptPlaces(language)
  const misplaced: Array<{ line: number; message: string }> = []
  for (const comment of commentsOf(content)) {
    if (comment.start < documentationEnd) continue
    if (comment.start < headerStart) {
      misplaced.push({
        line: comment.line,
        message:
          `a comment before the ${keyword} line is not kept: only one (* ... *) comment, the description of the ` +
          `POU, stands above it. Put this one ${where}`,
      })
    } else if (varStart !== -1 && comment.start < varStart) {
      const onHeader = headerLineEnd === -1 || comment.start < headerLineEnd
      misplaced.push({
        line: comment.line,
        message: onHeader
          ? `a comment on the ${keyword} line is not kept; put it ${where}`
          : `a comment between the ${keyword} line and the first VAR block is not kept; put it ${where}`,
      })
    } else if (endIndex !== -1 && comment.start > endIndex) {
      misplaced.push({ line: comment.line, message: `a comment after ${endKeyword} is not kept; put it ${where}` })
    }
  }
  return refusal(misplaced)
}

/** Why a `.dt` file holds a comment its model does not keep: only a structure field's trailing comment is kept. */
export function misplacedDataTypeComment(content: string): string | undefined {
  const kept = keptDataTypeCommentStarts(content)
  return refusal(
    commentsOf(content)
      .filter((comment) => !kept.has(comment.start))
      .map((comment) => ({
        line: comment.line,
        message:
          'a comment here is not kept: a data type keeps only a comment after a structure field, on the same ' +
          'line (`Speed : INT; (* rpm *)`). Enumerations and arrays keep none',
      })),
  )
}

/** Why the resource globals hold a comment that is not kept: only a declaration's trailing comment is. */
export function misplacedResourceGlobalComment(content: string): string | undefined {
  const parsed = parseVariableDeclarations(content)
  if (parsed.errors.length > 0) return undefined
  const kept = new Set<number>()
  for (const block of parsed.blocks) {
    for (const declaration of block.declarations) {
      const outer = declaration.fields.documentationOuter
      if (outer) kept.add(outer.start)
    }
  }
  return refusal(
    commentsOf(content)
      .filter((comment) => !kept.has(comment.start))
      .map((comment) => ({
        line: comment.line,
        message:
          'a comment here is not kept: the resource globals keep only a comment after a declaration, on the same ' +
          'line (`Speed : INT; (* rpm *)`)',
      })),
  )
}

/** Why a global variable list holds a comment: a list keeps none, on a declaration or elsewhere. */
export function misplacedGlobalVariableListComment(content: string): string | undefined {
  return refusal(
    commentsOf(content).map((comment) => ({
      line: comment.line,
      message: 'a global variable list keeps no comments, not even on a declaration; remove it',
    })),
  )
}

/**
 * Why an SFC block file holds a comment the editor does not keep, or undefined. Kept: one `(* ... *)` description
 * at the top and the comments of the body. Not kept: comments around the `sfc_parent` line or the header, and after
 * the END keyword.
 */
export function misplacedSfcBlockComment(content: string, kind: 'action' | 'transition'): string | undefined {
  const keyword = kind === 'action' ? 'ACTION' : 'TRANSITION'
  const blanked = blankTrivia(content)
  const header = new RegExp(`^\\s*${keyword}\\s+\\w+`, 'im').exec(blanked)
  if (!header) return undefined
  const headerLineEnd = content.indexOf('\n', header.index + header[0].length)
  const headerEnd = headerLineEnd === -1 ? content.length : headerLineEnd
  const ends = [...blanked.matchAll(new RegExp(`\\bEND_${keyword}\\b`, 'gi'))]
  const end = ends[ends.length - 1]?.index ?? -1
  const documentationEnd = content.length - extractDocumentation(content).remainingContent.length
  const kept = 'a block keeps one (* ... *) description at the top and the comments of its body'
  return refusal(
    commentsOf(content)
      .filter((comment) => comment.start >= documentationEnd)
      .flatMap((comment) => {
        if (comment.start < headerEnd) {
          return [{ line: comment.line, message: `a comment before the body is not kept: ${kept}` }]
        }
        if (end !== -1 && comment.start > end) {
          return [{ line: comment.line, message: `a comment after END_${keyword} is not kept: ${kept}` }]
        }
        return []
      }),
  )
}
