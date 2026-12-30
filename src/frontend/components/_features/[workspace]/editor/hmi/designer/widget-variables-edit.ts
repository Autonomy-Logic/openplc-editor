/**
 * Edits of a widget block's variables from the variables table: the block's text is patched in place with the
 * same parser, patcher and validation rules as a POU's variables.
 */
import type { PLCVariable } from '@root/middleware/shared/ports/types'
import { dropEmptyVarBlocks } from '@root/middleware/shared/utils/hmi/designer/widget-design'

import {
  createVariableValidation,
  updateVariableValidation,
} from '../../../../../../store/slices/project/validation/variables'
import {
  blankTrivia,
  parseVariableDeclarations,
  type TypeContext,
} from '../../../../../../utils/PLC/variable-declarations'
import { applyVariablesToText } from '../../../../../../utils/variable-text-edits'

export type WidgetVariablesEdit = { ok: true; source: string } | { ok: false; title?: string; message: string }

/** The classes a widget block declares, in the order their blocks are written. */
export const WIDGET_VARIABLE_CLASSES = ['input', 'inOut', 'output', 'local'] as const
const BLOCK_KEYWORD: Readonly<Record<string, string>> = {
  input: 'VAR_INPUT',
  inOut: 'VAR_IN_OUT',
  output: 'VAR_OUTPUT',
  local: 'VAR',
}
const PRAGMA_LINE = /^[ \t]*\{[^}\n]*\}[ \t]*$/
const HEADER_LINE = /FUNCTION_BLOCK[^\n]*\n/i
const NOT_READ = 'The widget block does not parse: fix it in the code view first.'

const refuse = (message: string, title?: string): WidgetVariablesEdit => ({
  ok: false,
  message,
  ...(title !== undefined ? { title } : {}),
})
const lineStart = (text: string, at: number): number => text.lastIndexOf('\n', at - 1) + 1
const lineEnd = (text: string, at: number): number => {
  const end = text.indexOf('\n', at)
  return end < 0 ? text.length : end + 1
}

export interface WidgetVariables {
  /** Every variable the block declares, its parts included, in the order written. */
  all: PLCVariable[]
  /** Indexes in `all` of the variables that are not parts. */
  shown: number[]
}

/** The variables of the widget block `source`; null when it does not parse. */
export function readWidgetVariables(
  whole: string,
  context: TypeContext,
  isWidget: (type: string) => boolean,
): WidgetVariables | null {
  const parsed = parseVariableDeclarations(blockOf(whole).block, context)
  if (parsed.errors.length > 0) return null
  const all = parsed.variables
  const shown = all.flatMap((v, i) => (v.class === 'local' && isWidget(v.type.value) ? [] : [i]))
  return { all, shown }
}

/** `source` with a block for the class, written after the blocks that come before it; unchanged when it has one. */
function withBlock(source: string, context: TypeContext, variableClass: string): string {
  const keyword = BLOCK_KEYWORD[variableClass]
  const blocks = parseVariableDeclarations(source, context).blocks
  if (keyword === undefined || blocks.some((b) => b.class === variableClass && b.flag === undefined)) return source
  const rank = (c: string | undefined): number => WIDGET_VARIABLE_CLASSES.findIndex((known) => known === c)
  const before = blocks.filter((b) => rank(b.class) >= 0 && rank(b.class) < rank(variableClass))
  const last = before[before.length - 1]
  const first = blocks[0]
  const header = HEADER_LINE.exec(source)
  const at = last
    ? lineEnd(source, last.endVarSpan.end - 1)
    : first
      ? lineStart(source, first.headerSpan.start)
      : header
        ? header.index + header[0].length
        : -1
  if (at < 0) return source
  return `${source.slice(0, at)}  ${keyword}\n  END_VAR\n${source.slice(at)}`
}

/** `source` without the pragma lines written above the declaration of the variable at `row`. */
function withoutPragmas(source: string, context: TypeContext, row: number): string {
  const declaration = parseVariableDeclarations(source, context).blocks.flatMap((b) => b.declarations)[row]
  if (!declaration) return source
  const end = lineStart(source, declaration.span.start)
  let start = end
  while (start > 0) {
    const previous = lineStart(source, start - 1)
    if (!PRAGMA_LINE.test(source.slice(previous, start - 1))) break
    start = previous
  }
  return source.slice(0, start) + source.slice(end)
}

/** Renames the uses of a variable in the block's code, after its declarations. */
function renameUses(source: string, context: TypeContext, from: string, to: string): string {
  const blocks = parseVariableDeclarations(source, context).blocks
  const body = blocks.reduce((at, b) => Math.max(at, b.endVarSpan.end), 0)
  const blank = blankTrivia(source)
  const uses = new RegExp(`(?<![\\w.])${from.replace(/[^\w]/g, '')}(?!\\w)`, 'gi')
  let out = source.slice(0, body)
  let at = body
  for (const match of blank.slice(body).matchAll(uses)) {
    const start = body + match.index
    out += source.slice(at, start) + to
    at = start + match[0].length
  }
  return out + source.slice(at)
}

const settled = (head: string, block: string, context: TypeContext): WidgetVariablesEdit =>
  parseVariableDeclarations(block, context).errors.length > 0
    ? refuse('The change would leave the widget block unreadable.')
    : { ok: true, source: head + block }

/** The block from its FUNCTION_BLOCK line on, and the pragma lines written before it. */
function blockOf(whole: string): { head: string; block: string } {
  const at = /^[ \t]*FUNCTION_BLOCK\b/im.exec(whole)?.index ?? 0
  return { head: whole.slice(0, at), block: whole.slice(at) }
}

/** Changes fields of the variable at `row` (an index among all the block's variables). */
export function updateWidgetVariable(
  whole: string,
  context: TypeContext,
  row: number,
  updates: Partial<PLCVariable>,
): WidgetVariablesEdit {
  const { head, block: source } = blockOf(whole)
  const parsed = parseVariableDeclarations(source, context)
  if (parsed.errors.length > 0) return refuse(NOT_READ)
  const all = parsed.variables
  const current = all[row]
  if (!current) return refuse('Variable not found')
  if (updates.class !== undefined && BLOCK_KEYWORD[updates.class] === undefined)
    return refuse('A widget declares inputs, in-outs, outputs and local variables.', 'Class not available')
  const validation = updateVariableValidation(all, updates, current)
  if (!validation.ok) return refuse(validation.message ?? 'The value is not valid.', validation.title)
  const next: PLCVariable = { ...current, ...updates, ...(validation.data ?? {}) }
  let text = source
  if (next.class !== current.class) {
    text = withBlock(withoutPragmas(text, context, row), context, next.class ?? 'local')
  }
  text = applyVariablesToText(
    text,
    all.map((v, i) => (i === row ? next : v)),
    context,
  )
  if (next.name.toUpperCase() !== current.name.toUpperCase() || next.name !== current.name)
    text = renameUses(text, context, current.name, next.name)
  return settled(head, dropEmptyVarBlocks(text), context)
}

/** Declares one more input, named after the last one. */
export function addWidgetVariableRow(whole: string, context: TypeContext): WidgetVariablesEdit {
  const { head, block: source } = blockOf(whole)
  const parsed = parseVariableDeclarations(source, context)
  if (parsed.errors.length > 0) return refuse(NOT_READ)
  const all = parsed.variables
  const draft: PLCVariable = {
    name: 'Value',
    class: 'input',
    type: { definition: 'base-type', value: 'BOOL' },
    location: '',
    documentation: '',
    debug: false,
  }
  const variable = { ...draft, ...createVariableValidation(all, draft) }
  return settled(head, applyVariablesToText(withBlock(source, context, 'input'), [...all, variable], context), context)
}

/** Takes the variable at `row` out of the block, with the pragmas written above it. */
export function removeWidgetVariableRow(whole: string, context: TypeContext, row: number): WidgetVariablesEdit {
  const { head, block: source } = blockOf(whole)
  const parsed = parseVariableDeclarations(source, context)
  if (parsed.errors.length > 0) return refuse(NOT_READ)
  const all = parsed.variables
  if (!all[row]) return refuse('Variable not found')
  const text = applyVariablesToText(
    withoutPragmas(source, context, row),
    all.filter((_, i) => i !== row),
    context,
  )
  return settled(head, dropEmptyVarBlocks(text), context)
}
