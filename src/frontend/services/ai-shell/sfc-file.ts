import type { PLCVariable } from '../../../middleware/shared/ports/types'
import type { SfcBlock } from '../../../middleware/shared/utils/sfc-layout/blocks'
import { allElements, type SfcChart } from '../../../middleware/shared/utils/sfc-layout/model'
import { planSfc, SFC_STEP_TYPE, sfcRuntimeVariables } from '../../../middleware/shared/utils/sfc-layout/plan'
import { parseSfcChart, SfcTextError } from '../../../middleware/shared/utils/sfc-layout/text'
import { sfcTypeOf } from '../../utils/PLC/sfc-variables'

/** A chart read from an SFC POU file, with the file line each element and action starts on, by id. */
export interface SfcChartText {
  chart: SfcChart
  lines: ReadonlyMap<string, number>
}

const startsComment = (text: string, at: number): boolean => text.startsWith('(*', at) || text.startsWith('//', at)

/** Index in `text` of the start of 1-based `line` and `column`. */
function offsetOf(text: string, line: number, column: number): number {
  let offset = 0
  for (let current = 1; current < line; current++) offset = text.indexOf('\n', offset) + 1
  return offset + column - 1
}

/**
 * Reads the chart `body`, which starts on line `firstLine` of its file. A refusal names the file line and column;
 * a comment the chart cannot hold is named as such.
 */
export function readSfcChartText(
  body: string,
  firstLine: number,
): { ok: true; text: SfcChartText } | { ok: false; reason: string } {
  const lines = new Map<string, number>()
  try {
    const chart = parseSfcChart(body, lines)
    for (const [id, line] of lines) lines.set(id, line + firstLine - 1)
    return { ok: true, text: { chart, lines } }
  } catch (error) {
    if (!(error instanceof SfcTextError)) throw error
    const line = error.line + firstLine - 1
    const source = body.replace(/\r\n/g, '\n')
    const at = offsetOf(source, error.line, error.column)
    const next = source.slice(at).search(/\S/)
    const comment = next !== -1 && startsComment(source, at + next)
    const reason = comment
      ? 'a comment between chart elements or after a chart line is not kept; put it inside inline code ' +
        '{ ... } or a condition, or on a variable declaration'
      : error.reason
    return { ok: false, reason: `line ${line}, column ${error.column}: ${reason}` }
  }
}

const lineOf = (text: SfcChartText, id: string | undefined): string => {
  const line = id === undefined ? undefined : text.lines.get(id)
  return line === undefined ? '' : `line ${line}: `
}

/**
 * Why the chart cannot run, one problem per entry with its line: the editor's own chart rules, then `Name()`
 * references to blocks the POU does not own, and a variable action that names one of its action blocks.
 */
export function sfcChartProblems(text: SfcChartText, blocks: readonly SfcBlock[]): string[] {
  const problems = planSfc(text.chart).errors.map((error) => `${lineOf(text, error.elementId)}${error.message}`)
  const owned = (kind: SfcBlock['kind'], name: string): SfcBlock | undefined =>
    blocks.find((block) => block.kind === kind && block.name.toUpperCase() === name.toUpperCase())
  const any = (name: string): SfcBlock | undefined =>
    blocks.find((block) => block.name.toUpperCase() === name.toUpperCase())
  for (const element of allElements(text.chart)) {
    if (element.kind === 'transition' && element.type === 'block' && !owned('transition', element.condition)) {
      const other = any(element.condition)
      problems.push(
        `${lineOf(text, element.id)}${element.condition}() is not a transition block of this POU` +
          (other ? ` (${other.name} is an action block)` : '; create it with openplc sfc transition create'),
      )
    }
    if (element.kind !== 'step') continue
    for (const action of element.actions) {
      if (action.type === 'block' && !owned('action', action.text)) {
        const other = any(action.text)
        problems.push(
          `${lineOf(text, action.id)}${action.text}() is not an action block of this POU` +
            (other ? ` (${other.name} is a transition block)` : '; create it with openplc sfc action create'),
        )
      } else if (action.type === 'variable' && owned('action', action.text)) {
        problems.push(`${lineOf(text, action.id)}${action.text} is an action block: write ${action.text}()`)
      }
    }
  }
  return problems
}

const MANAGED =
  'the editor declares the SFC_STEP and SFC_ACTION variables from the chart: leave them as the file shows them, or ' +
  'leave them out, and change the chart instead'

const normalValue = (value: string | null | undefined): string => (value ?? '').replace(/\s+/g, '').toUpperCase()

/**
 * How `variables` stand against the runtime variables the editor derives from `chart`. Every SFC_STEP and SFC_ACTION
 * declaration must be one the editor derives, as it derives it (type, initial value, local): one added, renamed,
 * retyped or with another initial value is a problem. The ones left out are `missing`: the editor declares them.
 */
export function sfcRuntimeDeclarations(
  variables: readonly PLCVariable[],
  chart: SfcChart,
  actionBlocks: readonly string[],
): { problems: string[]; missing: string[] } {
  const runtime = sfcRuntimeVariables(planSfc(chart), actionBlocks)
  const derived = new Map(runtime.map((needed) => [needed.name.toUpperCase(), needed]))
  const problems: string[] = []
  for (const variable of variables) {
    const needed = derived.get(variable.name.toUpperCase())
    const type = sfcTypeOf(variable)
    if (!needed) {
      if (type !== undefined) problems.push(`"${variable.name} : ${type}" is not a step or action of the chart`)
      continue
    }
    const role =
      needed.type === SFC_STEP_TYPE ? `the variable of step ${needed.name}` : 'an action variable of the chart'
    if (type !== needed.type) {
      problems.push(`"${variable.name}" is ${role} and stays ${needed.type}`)
    } else if (normalValue(variable.initialValue) !== normalValue(needed.initialValue)) {
      const value = needed.initialValue === undefined ? 'no initial value' : `the initial value ${needed.initialValue}`
      problems.push(`"${variable.name}" is ${role} and has ${value}`)
    } else if ((variable.class ?? 'local') !== 'local') {
      problems.push(`"${variable.name}" is ${role} and stays in VAR`)
    }
  }
  const names = new Set(variables.map((variable) => variable.name.toUpperCase()))
  const missing = runtime
    .filter((needed) => !names.has(needed.name.toUpperCase()))
    .map((needed) => `${needed.name} : ${needed.type}`)
  return { problems: problems.length > 0 ? [...problems, MANAGED] : [], missing }
}

const SFC_PARENT_LINE = /^\s*\{\s*attribute\s+'sfc_parent'\s*:=\s*'([^']*)'\s*\}/i

/** Why the frame of a block file is not the one of block `block`, or undefined: kind, name and parent. */
export function sfcBlockFrameProblem(content: string, block: SfcBlock): string | undefined {
  const keyword = block.kind === 'action' ? 'ACTION' : 'TRANSITION'
  const parentAt = content.search(/\{\s*attribute\s+'sfc_parent'/i)
  const parent = parentAt === -1 ? undefined : SFC_PARENT_LINE.exec(content.slice(parentAt))?.[1]
  if (parent === undefined) {
    return `the file must start with {attribute 'sfc_parent' := '${block.pou}'}, then ${keyword} ${block.name}`
  }
  if (parent !== block.pou) {
    return `${block.name} belongs to ${block.pou}, not ${parent}: keep {attribute 'sfc_parent' := '${block.pou}'}`
  }
  const header = /^\s*(ACTION|TRANSITION)\s+(\w+)/im.exec(content.slice(parentAt).replace(SFC_PARENT_LINE, ''))
  if (!header) return `expected ${keyword} ${block.name} after the sfc_parent line`
  if (header[1].toUpperCase() !== keyword) {
    return `${block.name} is ${block.kind === 'action' ? 'an action' : 'a transition'} block: its file declares ${keyword}`
  }
  if (header[2] !== block.name) {
    return `the file declares ${header[2]}, not ${block.name}; rename a block with 'openplc pou rename'`
  }
  const end = content.toUpperCase().lastIndexOf(`END_${keyword}`)
  const after = end === -1 ? '' : content.slice(end + `END_${keyword}`.length)
  if (after.trim() !== '') {
    const line = content.slice(0, end).split('\n').length
    return `line ${line}: nothing can follow END_${keyword}; the text after it is not kept`
  }
  return undefined
}
