/**
 * A widget made of parts as the designer edits it: the screen designer works on a screen whose diagram holds the
 * widget's parts. `toWidgetDesign` writes that screen from the widget block, on the same lines, and
 * `fromWidgetDesign` writes the block back from it, so every designer edit is an edit of the widget block.
 */
import { parse } from 'strucpp'

import { maskStComments } from '../references'
import { SourceText } from '../st-source-text'
import { removeProperty, setProperty } from './designer-edits'
import { parseDesignerBlock } from './designer-model'

/** The base of the widgets made of parts. */
export const COMPOSITE_BASE = 'HmiComposite'
/** The diagram that stands for the widget's drawing while it is designed. */
export const WIDGET_DESIGN_AREA = 'HmiDesignArea'

/** Name of the screen that shows `widget` while it is designed. */
export const widgetDesignScreen = (widget: string): string => `WidgetDesign__${widget}`

const HEADER = /(FUNCTION_BLOCK\s+)([A-Za-z_]\w*)(\s+EXTENDS\s+)([A-Za-z_]\w*)/i
/** The diagram is a fixed drawing of the widget's size, so it shows the parts at their size and never pans. */
const areaDeclaration = (size: WidgetDesignSize): string =>
  ` VAR ${WIDGET_DESIGN_AREA} : HmiDiagram := (AutoSize := TRUE, Span := 100, DesignW := ${size.width}, DesignH := ${size.height}); END_VAR`
const AREA_WRITTEN = new RegExp(`\\s*\\b${WIDGET_DESIGN_AREA}\\s*:\\s*HmiDiagram\\b[^;]*;`, 'i')
/** Parts declared where the diagram stood, on the header's line: they get a VAR block of their own lines. */
const VAR_ON_HEADER_LINE = /(EXTENDS[ \t]+[A-Za-z_]\w*)[ \t]+VAR\b((?:(?!END_VAR)[\s\S])*?)\s*END_VAR/i
const EMPTY_VAR_AFTER_HEADER = /(EXTENDS\s+[A-Za-z_]\w*)\s+VAR\s+END_VAR/i

const EMPTY_VAR_BLOCK =
  /^[ \t]*VAR(?:_INPUT|_OUTPUT|_IN_OUT|_TEMP)?(?:[ \t]+(?:RETAIN|CONSTANT))?[ \t]*\r?\n(?:[ \t]*\r?\n)*[ \t]*END_VAR[ \t]*(?:\r?\n|$)/gim

/** `source` without the VAR blocks that declare nothing. */
export const dropEmptyVarBlocks = (source: string): string => source.replace(EMPTY_VAR_BLOCK, '')

const same = (a: string, b: string): boolean => a.toUpperCase() === b.toUpperCase()

/** Size of a widget's drawing, in logical units. */
export interface WidgetDesignSize {
  width: number
  height: number
}

/** Smallest and largest side a widget's drawing can be given. */
export const WIDGET_SIZE_MIN = 8
export const WIDGET_SIZE_MAX = 4096
/** The drawing the designer shows for a widget block that states no size. */
export const WIDGET_SIZE_DEFAULT: WidgetDesignSize = { width: 320, height: 240 }

const SIZE_PRAGMA = /^[ \t]*\{attribute\s+'hmi_size'\s*:=\s*'\s*(\d+)\s*x\s*(\d+)\s*'\}[ \t]*\r?\n?/im

const sizeSide = (value: number): number =>
  Math.min(WIDGET_SIZE_MAX, Math.max(WIDGET_SIZE_MIN, Math.round(Number.isFinite(value) ? value : WIDGET_SIZE_MIN)))

/** The size the widget block `source` gives its drawing with the `hmi_size` pragma; null without one. */
export function widgetDesignSize(source: string): WidgetDesignSize | null {
  const header = HEADER.exec(source)
  const pragma = SIZE_PRAGMA.exec(header ? source.slice(0, header.index) : source)
  if (!pragma) return null
  return { width: sizeSide(Number(pragma[1])), height: sizeSide(Number(pragma[2])) }
}

/** The widget block `source` with its drawing's size written before its header; null takes the size out. */
export function setWidgetDesignSize(source: string, size: WidgetDesignSize | null): string {
  const header = HEADER.exec(source)
  if (!header) return source
  const before = source.slice(0, header.index).replace(SIZE_PRAGMA, '')
  const line = size === null ? '' : `{attribute 'hmi_size' := '${sizeSide(size.width)}x${sizeSide(size.height)}'}\n`
  const at = before.lastIndexOf('\n') + 1
  return `${before.slice(0, at)}${line}${before.slice(at)}${source.slice(header.index)}`
}

/** The block `source` extends, as written; empty when it extends none. */
export function blockBase(source: string): string {
  return HEADER.exec(source)?.[4] ?? ''
}

/**
 * Why the widget block `source`, made of parts, is edited as code and not drawn: it extends another widget made of
 * parts, or writes the Build or Run the build generates. Null when the designer edits it.
 */
export function widgetCodeOnlyReason(source: string): string | null {
  const base = blockBase(source)
  if (!same(base, COMPOSITE_BASE))
    return `It extends ${base}, itself made of parts, which the build refuses: extend ${COMPOSITE_BASE}.`
  const method = /\bMETHOD\b[^\n;:]*?\b(BUILD|RUN)\s*:/i.exec(maskStComments(source))?.[1]
  if (method === undefined) return null
  return `It writes its own ${method.toUpperCase() === 'BUILD' ? 'Build' : 'Run'} method, so it is edited as code.`
}

/** The screen that shows the parts of the widget block `source` on a diagram; `source` itself when it cannot be read. */
export function toWidgetDesign(source: string, isWidget: (type: string) => boolean): string {
  const parsed = parseDesignerBlock(source, isWidget)
  const header = HEADER.exec(source)
  if (!parsed.ok || !header) return source
  let text = source
  const parts = [...parsed.model.elements].sort((a, b) => b.lines.start - a.lines.start)
  for (const part of parts) {
    const edit = setProperty(text, parsed.model, part.name, 'Parent', `'${WIDGET_DESIGN_AREA}'`)
    if (edit.ok) text = edit.source
  }
  const end = header.index + header[0].length
  return `${text.slice(0, header.index)}${header[1]}${widgetDesignScreen(header[2])}${header[3]}HmiScreen${areaDeclaration(widgetDesignSize(source) ?? WIDGET_SIZE_DEFAULT)}${text.slice(end)}`
}

/**
 * The widget block `name`, extending `base`, from its design screen `text`: the diagram is taken out and what sits on
 * it becomes the block's parts. Null when `text` cannot be read.
 */
export function fromWidgetDesign(
  text: string,
  name: string,
  base: string,
  isWidget: (type: string) => boolean,
): string | null {
  const parsed = parseDesignerBlock(text, isWidget)
  if (!parsed.ok) return null
  let source = text
  const parts = parsed.model.elements
    .filter((e) => e.parent !== null && same(e.parent, WIDGET_DESIGN_AREA))
    .sort((a, b) => b.lines.start - a.lines.start)
  for (const part of parts) {
    const edit = removeProperty(source, parsed.model, part.name, 'Parent')
    if (edit.ok) source = edit.source
  }
  const block = source
    .replace(
      HEADER,
      (_all, keyword: string, _name: string, extending: string) => `${keyword}${name}${extending}${base}`,
    )
    .replace(AREA_WRITTEN, '')
    .replace(EMPTY_VAR_AFTER_HEADER, '$1')
    .replace(VAR_ON_HEADER_LINE, (_all, heading: string, declarations: string) => {
      const lines = declarations
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '')
      return `${heading}\n  VAR\n${lines.map((line) => `    ${line}`).join('\n')}\n  END_VAR`
    })
  return dropEmptyVarBlocks(block)
}

export type WidgetVariableDirection = 'input' | 'inout' | 'output'

/** One variable of a widget block's interface. */
export interface WidgetVariable {
  /** Name as written. */
  path: string
  /** Type as written. */
  type: string
  direction: WidgetVariableDirection
}

const BLOCK_OF = { input: 'VAR_INPUT', inout: 'VAR_IN_OUT', output: 'VAR_OUTPUT' } as const
const DIRECTION_OF: Readonly<Record<string, WidgetVariableDirection>> = {
  VAR_INPUT: 'input',
  VAR_IN_OUT: 'inout',
  VAR_OUTPUT: 'output',
}
const IDENTIFIER = /^[A-Za-z_]\w*$/
const TYPE_TEXT = /^[A-Za-z_][\w.]*(\s*[[(][\w\s.,#+-]*[\])])?(\s+OF\s+[A-Za-z_][\w.]*)?$/i
const PRAGMA_LINE = /^[ \t]*\{[^}\n]*\}[ \t]*$/

const lineStart = (text: string, at: number): number => text.lastIndexOf('\n', at - 1) + 1
const lineEnd = (text: string, at: number): number => {
  const end = text.indexOf('\n', at)
  return end < 0 ? text.length : end + 1
}

/** The inputs, in-outs and outputs of the widget block `source`, which its parts can be bound to. */
export function widgetInterface(source: string): WidgetVariable[] {
  const fb = parse(source).ast?.functionBlocks[0]
  if (!fb) return []
  const text = new SourceText(source)
  return fb.varBlocks.flatMap((block) => {
    const direction = DIRECTION_OF[block.blockType]
    if (direction === undefined) return []
    return block.declarations.flatMap((d) =>
      d.names.map((n, i) => ({
        path: d.nameSpans?.[i] ? text.slice(d.nameSpans[i]) : n,
        type: text.slice(d.type.sourceSpan),
        direction,
      })),
    )
  })
}

export type WidgetInterfaceEdit = { ok: true; source: string } | { ok: false; message: string }

/** Declares a new input or output of the widget block `source`, after the last one of its kind. */
export function addWidgetVariable(
  source: string,
  direction: WidgetVariableDirection,
  name: string,
  type: string,
): WidgetInterfaceEdit {
  const fb = parse(source).ast?.functionBlocks[0]
  const header = HEADER.exec(source)
  if (!fb || !header) return { ok: false, message: 'The widget block does not parse.' }
  if (!IDENTIFIER.test(name)) return { ok: false, message: `'${name}' is not a name.` }
  if (!TYPE_TEXT.test(type.trim())) return { ok: false, message: `'${type}' is not a type.` }
  const taken = fb.varBlocks.some((b) => b.declarations.some((d) => d.names.some((n) => same(n, name))))
  if (taken || fb.methods.some((m) => same(m.name, name)))
    return { ok: false, message: `${name} is already declared in this widget.` }
  const text = new SourceText(source)
  const declaration = `    ${name} : ${type.trim()};\n`
  const blocks = fb.varBlocks.filter((b) => b.blockType === BLOCK_OF[direction])
  const block = blocks[blocks.length - 1]
  if (block) {
    const endVar = source.toUpperCase().lastIndexOf('END_VAR', text.end(block.sourceSpan))
    const at = lineStart(source, endVar)
    return { ok: true, source: `${source.slice(0, at)}${declaration}${source.slice(at)}` }
  }
  const before = fb.varBlocks.filter(
    (b) =>
      direction !== 'input' &&
      (b.blockType === 'VAR_INPUT' || (direction === 'output' && b.blockType === 'VAR_IN_OUT')),
  )
  const lastBefore = before[before.length - 1]
  const at = lastBefore
    ? lineEnd(source, text.end(lastBefore.sourceSpan) - 1)
    : lineEnd(source, header.index + header[0].length)
  return {
    ok: true,
    source: `${source.slice(0, at)}  ${BLOCK_OF[direction]}\n${declaration}  END_VAR\n${source.slice(at)}`,
  }
}

/** Takes the input or output `name` out of the widget block `source`, with the pragmas written above it. */
export function removeWidgetVariable(source: string, name: string): WidgetInterfaceEdit {
  const fb = parse(source).ast?.functionBlocks[0]
  if (!fb) return { ok: false, message: 'The widget block does not parse.' }
  const text = new SourceText(source)
  for (const block of fb.varBlocks) {
    if (DIRECTION_OF[block.blockType] === undefined) continue
    const declaration = block.declarations.find((d) => d.names.some((n) => same(n, name)))
    if (!declaration) continue
    if (declaration.names.length > 1)
      return { ok: false, message: `${name} is declared with others: remove it in the code view.` }
    const from = text.start(declaration.sourceSpan)
    const semicolon = source.indexOf(';', text.end(declaration.sourceSpan) - 1)
    let start = lineStart(source, from)
    const end = lineEnd(source, semicolon)
    // Another declaration on the same line stays: only this one and the spaces after it go.
    if (source.slice(start, from).trim() !== '' || source.slice(semicolon + 1, end).trim() !== '') {
      const rest = source.slice(semicolon + 1)
      return { ok: true, source: `${source.slice(0, from)}${rest.slice(rest.length - rest.trimStart().length)}` }
    }
    while (start > 0) {
      const previous = lineStart(source, start - 1)
      if (!PRAGMA_LINE.test(source.slice(previous, start - 1))) break
      start = previous
    }
    return { ok: true, source: `${source.slice(0, start)}${source.slice(end)}` }
  }
  return { ok: false, message: `${name} is not an input or output of this widget.` }
}
