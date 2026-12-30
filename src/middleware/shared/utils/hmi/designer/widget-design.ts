/**
 * A widget made of parts as the designer edits it: the screen designer works on a screen whose diagram holds the
 * widget's parts. `toWidgetDesign` writes that screen from the widget block, on the same lines, and
 * `fromWidgetDesign` writes the block back from it, so every designer edit is an edit of the widget block.
 */
import { parse } from 'strucpp'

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
const AREA_DECLARATION = ` VAR ${WIDGET_DESIGN_AREA} : HmiDiagram := (AutoSize := TRUE, Span := 100); END_VAR`
const AREA_WRITTEN = new RegExp(`\\s*\\b${WIDGET_DESIGN_AREA}\\s*:\\s*HmiDiagram\\b[^;]*;`, 'i')
const EMPTY_VAR_AFTER_HEADER = /(EXTENDS\s+[A-Za-z_]\w*)\s+VAR\s+END_VAR/i

const same = (a: string, b: string): boolean => a.toUpperCase() === b.toUpperCase()

/** The block `source` extends, as written; empty when it extends none. */
export function blockBase(source: string): string {
  return HEADER.exec(source)?.[4] ?? ''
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
  return `${text.slice(0, header.index)}${header[1]}${widgetDesignScreen(header[2])}${header[3]}HmiScreen${AREA_DECLARATION}${text.slice(end)}`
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
  return source
    .replace(
      HEADER,
      (_all, keyword: string, _name: string, extending: string) => `${keyword}${name}${extending}${base}`,
    )
    .replace(AREA_WRITTEN, '')
    .replace(EMPTY_VAR_AFTER_HEADER, '$1')
}

/** The inputs, outputs and in-outs of the widget block `source`, as variables its parts can be bound to. */
export function widgetInterface(source: string): Array<{ path: string; type: string }> {
  const fb = parse(source).ast?.functionBlocks[0]
  if (!fb) return []
  const text = new SourceText(source)
  return fb.varBlocks
    .filter((b) => b.blockType === 'VAR_INPUT' || b.blockType === 'VAR_OUTPUT' || b.blockType === 'VAR_IN_OUT')
    .flatMap((b) => b.declarations)
    .flatMap((d) =>
      d.names.map((n, i) => ({
        path: d.nameSpans?.[i] ? text.slice(d.nameSpans[i]) : n,
        type: text.slice(d.type.sourceSpan),
      })),
    )
}
