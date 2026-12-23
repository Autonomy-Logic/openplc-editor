/** What an SFC chart shows of a running program: the variables behind its steps, actions and conditions. */

import type { SfcLayout } from '../../middleware/shared/utils/sfc-layout/layout'
import { allElements, type SfcAction, type SfcChart } from '../../middleware/shared/utils/sfc-layout/model'
import { SFC_RUNTIME_TYPE_FIELDS, sfcActionControlName } from '../../middleware/shared/utils/sfc-layout/plan'
import { stCodeMatches } from '../../middleware/shared/utils/st-text/scan'
import type { ViewRect } from './debug-diagram-viewport'

type NamedVariable = { name: string; type: { definition: string; value: string } }

/** Name of the BOOL that tells whether a step is active this scan. */
export const sfcStepActiveName = (step: string): string => `${step}.X`

/**
 * `expression` with its variable, and a step or action member, spelt as declared in `variables`, as debug keys are;
 * subscripts and other members stay as written. Unchanged when no variable of `variables` has its name.
 */
export function sfcDeclaredName(expression: string, variables: readonly NamedVariable[]): string {
  const base = /^[A-Za-z_]\w*/.exec(expression)?.[0]
  const variable = base && variables.find((candidate) => candidate.name.toUpperCase() === base.toUpperCase())
  if (!base || !variable) return expression
  const rest = expression.slice(base.length)
  return rest.startsWith('.') ? declaredSpelling(expression, variable) : variable.name + rest
}

/**
 * Name whose BOOL value an action row shows, spelt as declared in `variables`, null when nothing shows when it runs.
 * A variable action shows its variable. An entry or active action, and inline code with N or P, run with their step
 * (`_FIRST` on its first scan, `X` while active). An action block with an IEC qualifier shows its run flag. An exit
 * action runs for one scan as its step ends, which no step member records, so it shows nothing.
 */
export function sfcActionDebugName(
  action: SfcAction,
  step: string,
  variables: readonly NamedVariable[],
): string | null {
  const name = actionDebugName(action, step)
  return name === null ? null : sfcDeclaredName(name, variables)
}

function actionDebugName(action: SfcAction, step: string): string | null {
  const text = action.text.trim()
  if (text === '') return null
  if (action.type === 'variable') return text
  if (action.qualifier === 'entry') return `${step}._FIRST`
  if (action.qualifier === 'active') return sfcStepActiveName(step)
  if (action.qualifier === 'exit') return null
  if (action.type === 'block') return `${sfcActionControlName(text.replace(/\(\s*\)$/, ''))}.X`
  if (action.qualifier === 'N') return sfcStepActiveName(step)
  if (action.qualifier === 'P') return `${step}._FIRST`
  return null
}

/** Variables of `variables` an inline condition names, in the order they first appear. */
export function sfcConditionVariables<V extends NamedVariable>(condition: string, variables: readonly V[]): V[] {
  const byName = new Map(variables.map((variable) => [variable.name.toUpperCase(), variable]))
  const found: V[] = []
  for (const match of stCodeMatches(condition, /[A-Za-z_][A-Za-z0-9_]*/g)) {
    const variable = byName.get(match[0].toUpperCase())
    if (variable && !found.includes(variable)) found.push(variable)
  }
  return found
}

type OperandMatch = { expression: string; start: number; end: number }

/** `expression` spelt as declared: the variable's name, and a step or action member's name. */
function declaredSpelling(expression: string, variable: NamedVariable): string {
  const [, ...members] = expression.split('.')
  const fields = SFC_RUNTIME_TYPE_FIELDS[variable.type.value.toUpperCase()]
  const spelt = members.map((member, index) =>
    index === 0 ? (fields?.find((field) => field.name.toUpperCase() === member.toUpperCase())?.name ?? member) : member,
  )
  return [variable.name, ...spelt].join('.')
}

/**
 * Every place an inline condition reads a variable of `variables`, outside strings and comments: a plain name or a
 * member expression (`S1.T`, `Tank.Level`), spelt as declared. A name followed by `(` or `[`, and a word of a typed
 * literal (`T#3s`), are left out.
 */
function operandMatches(condition: string, variables: readonly NamedVariable[]): OperandMatch[] {
  const byName = new Map(variables.map((variable) => [variable.name.toUpperCase(), variable]))
  const matches: OperandMatch[] = []
  for (const match of stCodeMatches(condition, /[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/g)) {
    const written = match[0]
    const end = match.index + written.length
    const previous = condition[match.index - 1]
    const next = condition.slice(end).trimStart()[0]
    if (previous === '.' || previous === '#' || next === '(' || next === '[' || next === '#') continue
    const variable = byName.get(written.split('.')[0].toUpperCase())
    if (variable) matches.push({ expression: declaredSpelling(written, variable), start: match.index, end })
  }
  return matches
}

/** The variables and member expressions an inline condition reads, each once, in the order they first appear. */
export function sfcConditionOperands(condition: string, variables: readonly NamedVariable[]): string[] {
  return [...new Set(operandMatches(condition, variables).map((match) => match.expression))]
}

/**
 * Names to poll for the chart elements in `elementIds` (every element when null). `names` are whole expressions;
 * every leaf under an `expand` name is polled too (a step or structure named in a condition).
 */
export function sfcDebugTargets(
  chart: SfcChart,
  elementIds: ReadonlySet<string> | null,
  variables: readonly NamedVariable[],
): { names: Set<string>; expand: Set<string> } {
  const names = new Set<string>()
  const expand = new Set<string>()
  for (const element of allElements(chart)) {
    if (elementIds && !elementIds.has(element.id)) continue
    if (element.kind === 'step') {
      names.add(sfcDeclaredName(sfcStepActiveName(element.name), variables))
      for (const action of element.actions) {
        const name = sfcActionDebugName(action, element.name, variables)
        if (name) names.add(name)
      }
    } else if (element.kind === 'transition' && element.type === 'inline') {
      for (const variable of sfcConditionVariables(element.condition, variables)) {
        names.add(variable.name)
        if (variable.type.definition !== 'base-type') expand.add(variable.name)
      }
    }
  }
  return { names, expand }
}

/** Ids of the steps, transitions and jumps whose box overlaps `view`, in layout order. */
export function sfcElementsInView(layout: SfcLayout, view: ViewRect): string[] {
  if (view.width <= 0 || view.height <= 0) return []
  return layout.nodes
    .filter(
      (node) =>
        node.x - node.left <= view.x + view.width &&
        node.x + node.right >= view.x &&
        node.y <= view.y + view.height &&
        node.y + node.h >= view.y,
    )
    .map((node) => node.element.id)
}

/** Geometry of the value badge drawn after a variable of an inline condition, in chart px. */
export const SFC_BADGE = { h: 16, charW: 6.05, pad: 5, before: 5, after: 6 } as const

/** A piece of an inline condition: its text, ending in a variable when `badge` holds that variable's value badge. */
export type SfcConditionPart = { text: string; badge?: { operand: string; chars: number } }

const VALUE_CHARS: Readonly<Record<string, number>> = {
  BOOL: 5,
  SINT: 4,
  USINT: 4,
  BYTE: 4,
  INT: 6,
  UINT: 6,
  WORD: 6,
  DINT: 11,
  UDINT: 11,
  DWORD: 11,
}
const OTHER_VALUE_CHARS = 14

/** Type of an operand: its variable's type, or a member's type when the variable is a step or action. */
function operandType(operand: string, variables: readonly NamedVariable[]): string | undefined {
  const [base, member, ...rest] = operand.split('.')
  const variable = variables.find((candidate) => candidate.name.toUpperCase() === base.toUpperCase())
  if (!variable) return undefined
  if (member === undefined) return variable.type.definition === 'base-type' ? variable.type.value : undefined
  if (rest.length > 0) return undefined
  return SFC_RUNTIME_TYPE_FIELDS[variable.type.value.toUpperCase()]?.find(
    (field) => field.name.toUpperCase() === member.toUpperCase(),
  )?.type
}

/**
 * An inline condition cut after each variable it reads, as the ST editor shows values: each part but a trailing one
 * ends in a variable and carries its badge, with room for `= ` and the longest value of the variable's type.
 */
export function sfcConditionParts(condition: string, variables: readonly NamedVariable[]): SfcConditionPart[] {
  const parts: SfcConditionPart[] = []
  let from = 0
  for (const match of operandMatches(condition, variables)) {
    const value = VALUE_CHARS[operandType(match.expression, variables)?.toUpperCase() ?? ''] ?? OTHER_VALUE_CHARS
    parts.push({ text: condition.slice(from, match.end), badge: { operand: match.expression, chars: value + 2 } })
    from = match.end
  }
  if (from < condition.length) parts.push({ text: condition.slice(from) })
  return parts
}

export const sfcBadgeWidth = (chars: number): number => chars * SFC_BADGE.charW + SFC_BADGE.pad * 2

/** Room the badges of an inline condition add to its text. */
export function sfcBadgesWidth(parts: readonly SfcConditionPart[]): number {
  return parts.reduce<number>(
    (sum, part) => sum + (part.badge ? SFC_BADGE.before + sfcBadgeWidth(part.badge.chars) + SFC_BADGE.after : 0),
    0,
  )
}

/** A badge's label within `chars` characters: `= value`; a longer one ends in an ellipsis. */
export function sfcBadgeLabel(chars: number, value: string): string {
  const label = `= ${value}`
  return label.length <= chars ? label : `${label.slice(0, chars - 1)}…`
}
