/**
 * SFC POU emitter. The chart becomes the POU's Structured Text body: the steps are SFC_STEP variables whose `X` is
 * the chart's state, and one cycle runs exit actions, step update, entry actions, active actions, the actions driven
 * by qualifiers, then the transitions, which set `_X` for the next cycle. The POU's action and transition blocks
 * follow it as ACTION and TRANSITION declarations naming it as their parent.
 */

import {
  mergeSfcRuntimeVariables,
  planSfc,
  SFC_ACTION_TYPE,
  SFC_STEP_TYPE,
  type SfcActionUse,
  type SfcNamedAction,
  type SfcPlan,
  sfcRuntimeVariables,
} from '../../../../../middleware/shared/utils/sfc-layout/plan'
import type { ProgramChunk } from '../helpers/program'
import { reIndentText } from '../helpers/text-helpers'
import type { TranspilePou, TranspileProject, TranspileVariable } from '../types'
import { emitGraphicalBody } from './pou-graphical'
import { generateTextualPou } from './pou-textual'

const SFC_TYPES: readonly string[] = [SFC_STEP_TYPE, SFC_ACTION_TYPE]

function sfcTypeOf(variable: TranspileVariable): string | undefined {
  if (variable.type.definition !== 'derived' && variable.type.definition !== 'user-data-type') return undefined
  const name = variable.type.value.toUpperCase()
  return SFC_TYPES.includes(name) ? name : undefined
}

/** `text` as statements: a missing final semicolon is added. */
function statements(text: string): string[] {
  const trimmed = text.trim()
  if (trimmed === '') return []
  const closed = trimmed.endsWith(';') ? trimmed : `${trimmed};`
  return closed.split('\n').map((line) => line.trimEnd())
}

function guarded(condition: string, body: string[]): string[] {
  return [`IF ${condition} THEN`, ...body.map((line) => `  ${line}`), 'END_IF;']
}

function anyOf(terms: string[]): string {
  return terms.length === 0 ? 'FALSE' : terms.join(' OR ')
}

function stepsWith(uses: SfcActionUse[], qualifier: SfcActionUse['qualifier']): SfcActionUse[] {
  return uses.filter((use) => use.qualifier === qualifier)
}

/** The statements of a variable whose qualifiers are all N, L or D: the OR of its steps. */
function directVariable(action: SfcNamedAction): string[] {
  const terms = action.uses.map((use) => {
    if (use.qualifier === 'L') return `(${use.step}.X AND ${use.step}.T < ${use.time})`
    if (use.qualifier === 'D') return `(${use.step}.X AND ${use.step}.T >= ${use.time})`
    return `${use.step}.X`
  })
  return [`${action.target} := ${anyOf(terms)};`]
}

/** The statements of a variable whose qualifiers are all S, DS or R: the variable itself is the latch. */
function latchedVariable(action: SfcNamedAction): string[] {
  const lines: string[] = []
  const sets = [
    ...stepsWith(action.uses, 'S').map((use) => `${use.step}.X`),
    ...stepsWith(action.uses, 'DS').map((use) => `(${use.step}.X AND ${use.step}.T >= ${use.time})`),
  ]
  if (sets.length > 0) lines.push(...guarded(anyOf(sets), [`${action.target} := TRUE;`]))
  const resets = stepsWith(action.uses, 'R').map((use) => `${use.step}.X`)
  if (resets.length > 0) lines.push(...guarded(anyOf(resets), [`${action.target} := FALSE;`]))
  return lines
}

/**
 * The statements of an action whose state is kept in the SFC_ACTION variable `control`: `_X` is whether the action
 * is active, `X` whether it runs in this cycle, which includes one more cycle after it stops being active.
 */
function controlledAction(action: SfcNamedAction, control: string): string[] {
  const { uses } = action
  const lines: string[] = [`${control}.X := ${control}._X;`]
  const terms: string[] = []

  for (const use of stepsWith(uses, 'N')) terms.push(`${use.step}.X`)
  for (const use of stepsWith(uses, 'P')) terms.push(`${use.step}._FIRST`)
  for (const use of stepsWith(uses, 'L')) terms.push(`(${use.step}.X AND ${use.step}.T < ${use.time})`)
  for (const use of stepsWith(uses, 'D')) terms.push(`(${use.step}.X AND ${use.step}.T >= ${use.time})`)

  const stored = [
    ...stepsWith(uses, 'S').map((use) => `${use.step}.X`),
    ...stepsWith(uses, 'DS').map((use) => `(${use.step}.X AND ${use.step}.T >= ${use.time})`),
  ]
  if (stored.length > 0) {
    lines.push(...guarded(anyOf(stored), [`${control}._STORED := TRUE;`]))
    terms.push(`${control}._STORED`)
  }
  for (const [qualifier, flag] of [
    ['SD', '_SD'],
    ['SL', '_SL'],
  ] as const) {
    const starts = stepsWith(uses, qualifier)
    if (starts.length === 0) continue
    lines.push(
      ...guarded(`(${anyOf(starts.map((use) => `${use.step}.X`))}) AND NOT ${control}.${flag}`, [
        `${control}.${flag} := TRUE;`,
        `${control}.${flag}_T := TIME();`,
      ]),
    )
    const compare = qualifier === 'SD' ? '>=' : '<'
    for (const use of starts)
      terms.push(`(${control}.${flag} AND TIME() - ${control}.${flag}_T ${compare} ${use.time})`)
  }

  const resets = stepsWith(uses, 'R').map((use) => `${use.step}.X`)
  if (resets.length > 0) {
    lines.push(
      ...guarded(anyOf(resets), [
        `${control}._STORED := FALSE;`,
        `${control}._SD := FALSE;`,
        `${control}._SL := FALSE;`,
      ]),
    )
  }
  const active = terms.length > 1 ? `(${anyOf(terms)})` : anyOf(terms)
  lines.push(`${control}._X := ${resets.length > 0 ? `${active} AND NOT (${anyOf(resets)})` : active};`)
  lines.push(`${control}.X := ${control}.X OR ${control}._X;`)
  if (action.kind === 'variable') lines.push(`${action.target} := ${control}._X;`)
  else lines.push(...guarded(`${control}.X`, [`${action.target}();`]))
  return lines
}

/** The Structured Text body of a planned chart. */
export function generateSfcBody(plan: SfcPlan): string {
  const lines: string[] = []
  const section = (title: string, body: string[]): void => {
    if (body.length === 0) return
    if (lines.length > 0) lines.push('')
    lines.push(`(* ${title} *)`, ...body)
  }
  const stepCode = (phase: 'entry' | 'active' | 'exit', condition: (step: string) => string): string[] =>
    plan.stepActions
      .filter((action) => action.phase === phase)
      .flatMap((action) =>
        guarded(condition(action.step), action.type === 'block' ? [`${action.text}();`] : statements(action.text)),
      )

  section(
    'Exit actions',
    stepCode('exit', (step) => `${step}.X AND NOT ${step}._X`),
  )
  section(
    'Steps',
    plan.steps.flatMap(({ name }) => [
      `${name}._FIRST := ${name}._X AND NOT ${name}.X;`,
      ...guarded(`${name}._FIRST`, [`${name}._T := TIME();`]),
      `${name}.X := ${name}._X;`,
      ...guarded(`${name}.X`, [`${name}.T := TIME() - ${name}._T;`]),
    ]),
  )
  section(
    'Entry actions',
    stepCode('entry', (step) => `${step}._FIRST`),
  )
  section(
    'Active actions',
    stepCode('active', (step) => `${step}.X`),
  )

  const actions: string[] = []
  for (const action of plan.namedActions) {
    if (action.mode === 'direct') actions.push(...directVariable(action))
    else if (action.mode === 'latch') actions.push(...latchedVariable(action))
    else if (action.control !== undefined) actions.push(...controlledAction(action, action.control))
  }
  for (const action of plan.inlineActions) {
    const { step, time } = action
    const condition =
      action.qualifier === 'P'
        ? `${step}._FIRST`
        : action.qualifier === 'L'
          ? `${step}.X AND ${step}.T < ${time}`
          : action.qualifier === 'D'
            ? `${step}.X AND ${step}.T >= ${time}`
            : `${step}.X`
    actions.push(...guarded(condition, statements(action.code)))
  }
  section('Actions', actions)

  section(
    'Transitions',
    plan.groups.flatMap((group) => {
      const inner: string[] = []
      group.arcs.forEach((arc, index) => {
        const condition = arc.conditionType === 'block' ? `${arc.condition}()` : `(${arc.condition})`
        inner.push(`${index === 0 ? 'IF' : 'ELSIF'} ${condition} THEN`)
        for (const source of group.sources) inner.push(`  ${source}._X := FALSE;`)
        for (const target of arc.targets) inner.push(`  ${target}._X := TRUE;`)
      })
      inner.push('END_IF;')
      return guarded(group.sources.map((source) => `${source}.X`).join(' AND '), inner)
    }),
  )
  return `${lines.join('\n')}\n`
}

function blockText(block: TranspilePou, parent: TranspilePou, project: TranspileProject, hoisted: TranspileVariable[]) {
  const kind = block.sfcBlock?.kind === 'transition' ? 'TRANSITION' : 'ACTION'
  let body: string
  if (block.body.language === 'st' || block.body.language === 'il') {
    // Text goes to the compiler as written; it converts IL itself, as for any POU.
    body = block.body.value.trim() === '' ? '' : reIndentText(block.body.value, 2)
  } else if (block.body.language === 'ld' || block.body.language === 'fbd') {
    // The diagram is read with the parent's variables; what it adds of its own is declared in the parent.
    const emitted = emitGraphicalBody(
      {
        ...block,
        pouType: kind === 'TRANSITION' ? 'function' : 'function-block',
        interface: {
          variables: [...parent.interface.variables, ...hoisted],
          ...(kind === 'TRANSITION' ? { returnType: 'BOOL' } : {}),
        },
      },
      project,
    )
    for (const synthetic of emitted.syntheticVars) {
      const taken = [...parent.interface.variables, ...hoisted].some(
        (variable) => variable.name.toUpperCase() === synthetic.name.toUpperCase(),
      )
      if (taken) {
        throw new Error(
          `block "${block.name}" needs the variable "${synthetic.name}", which "${parent.name}" already has`,
        )
      }
      hoisted.push({ name: synthetic.name, type: { definition: 'derived', value: synthetic.type }, class: 'local' })
    }
    body = emitted.bodySt
  } else {
    throw new Error(`block "${block.name}" is written in ${block.body.language}, which blocks cannot use yet`)
  }
  const text = body === '' || body.endsWith('\n') ? body : `${body}\n`
  return `{attribute 'sfc_parent' := '${parent.name}'}\n${kind} ${block.name}\n${text}END_${kind}\n\n`
}

/**
 * Emit an SFC POU and its blocks. Throws with every problem of the chart when it cannot run, or when one of the
 * variables it needs has the name of another variable of the POU.
 */
export function generateSfcPou(pou: TranspilePou, project: TranspileProject): ProgramChunk[] {
  if (pou.body.language !== 'sfc') {
    throw new Error(`generateSfcPou called with non-SFC body "${pou.body.language}"`)
  }
  const plan = planSfc(pou.body.value)
  if (plan.errors.length > 0) {
    throw new Error([...new Set(plan.errors.map((error) => error.message))].join(' '))
  }

  const blocks = project.pous.filter((candidate) => candidate.sfcBlock?.parent === pou.name)
  const actionBlocks = blocks.filter((block) => block.sfcBlock?.kind === 'action').map((block) => block.name)
  const merged = mergeSfcRuntimeVariables(pou.interface.variables, sfcRuntimeVariables(plan, actionBlocks), {
    name: (variable) => variable.name,
    sfcType: sfcTypeOf,
    create: (runtime): TranspileVariable => ({
      name: runtime.name,
      type: { definition: 'derived', value: runtime.type },
      class: 'local',
      ...(runtime.initialValue !== undefined ? { initialValue: runtime.initialValue } : {}),
    }),
    withInitialValue: (variable, initialValue): TranspileVariable => {
      const copy = { ...variable }
      if (initialValue === undefined) delete copy.initialValue
      else copy.initialValue = initialValue
      return copy
    },
  })
  if (merged.conflicts.length > 0) {
    throw new Error(
      `the chart needs ${merged.conflicts.map((name) => `"${name}"`).join(', ')}, already used by another variable`,
    )
  }

  const parent: TranspilePou = { ...pou, interface: { ...pou.interface, variables: merged.variables } }
  const hoisted: TranspileVariable[] = []
  const blockTexts = blocks.map((block) => blockText(block, parent, project, hoisted))
  const chunks = generateTextualPou(
    {
      ...parent,
      interface: { ...parent.interface, variables: [...merged.variables, ...hoisted] },
      body: { language: 'st', value: generateSfcBody(plan) },
    },
    project,
  )
  return [...chunks, ...blockTexts.map((text): ProgramChunk => [text, []])]
}
