/**
 * SFC POU emitter. State: SFC_STEP variables (`X`). Cycle: left steps (`T` cleared), exit, step update, entry, `T`,
 * active, qualifier actions, transitions (set `_X`, restart `T`). Qualifier actions, as in CODESYS: in code-point
 * order, each variable action's update and each action block's last call (its Q fell); then the active block calls.
 * Blocks follow as ACTION/TRANSITION under `sfc_parent`.
 */

import {
  mergeSfcRuntimeVariables,
  planSfc,
  SFC_ACTION_TYPE,
  SFC_STEP_TYPE,
  type SfcActionUse,
  type SfcInlineAction,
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

/** Whether the last line of `text` may end in a `//` comment: a closer then goes on its own line. */
const endsInLineComment = (text: string): boolean => (text.split('\n').pop() ?? '').includes('//')

/** Appends a missing final semicolon. */
function statements(text: string): string[] {
  const trimmed = text.trim()
  if (trimmed === '') return []
  const closed = trimmed.endsWith(';') ? trimmed : endsInLineComment(trimmed) ? `${trimmed}\n;` : `${trimmed};`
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

/** L and D time from the step's first active cycle (`_TQ`), not from `T`. */
const limited = (step: string, time: string): string => `(${step}.X AND TIME() - ${step}._TQ < ${time})`
const delayed = (step: string, time: string): string => `(${step}.X AND TIME() - ${step}._TQ >= ${time})`

/** When inline code with each qualifier runs. */
const INLINE_CONDITION: Record<SfcInlineAction['qualifier'], (step: string, time: string) => string> = {
  N: (step) => `${step}.X`,
  P: (step) => `${step}._FIRST`,
  L: limited,
  D: delayed,
}

/** Variable with N, L, D only: OR of its steps. */
function directVariable(action: SfcNamedAction): string[] {
  const terms = action.uses.map((use) => {
    if (use.qualifier === 'L') return limited(use.step, use.time)
    if (use.qualifier === 'D') return delayed(use.step, use.time)
    return `${use.step}.X`
  })
  return [`${action.target} := ${anyOf(terms)};`]
}

/** Variable with S, DS, R only: latched on itself. */
function latchedVariable(action: SfcNamedAction): string[] {
  const lines: string[] = []
  const sets = [
    ...stepsWith(action.uses, 'S').map((use) => `${use.step}.X`),
    ...stepsWith(action.uses, 'DS').map((use) => delayed(use.step, use.time)),
  ]
  if (sets.length > 0) lines.push(...guarded(anyOf(sets), [`${action.target} := TRUE;`]))
  const resets = stepsWith(action.uses, 'R').map((use) => `${use.step}.X`)
  if (resets.length > 0) lines.push(...guarded(anyOf(resets), [`${action.target} := FALSE;`]))
  return lines
}

/**
 * Action with SFC_ACTION `control`: `_X` active, `X` runs this cycle (one extra cycle after deactivation). Returns the
 * state update; a block's call is emitted by the caller. `_SD_T`/`_SL_T` hold the end of the delay or limit, set from
 * the time of the step that started it (CODESYS).
 */
function controlledAction(action: SfcNamedAction, control: string): string[] {
  const { uses } = action
  const lines: string[] = [`${control}.X := ${control}._X;`]
  const terms: string[] = []

  for (const use of stepsWith(uses, 'N')) terms.push(`${use.step}.X`)
  for (const use of stepsWith(uses, 'P')) terms.push(`${use.step}._FIRST`)
  for (const use of stepsWith(uses, 'L')) terms.push(limited(use.step, use.time))
  for (const use of stepsWith(uses, 'D')) terms.push(delayed(use.step, use.time))

  const stored = [
    ...stepsWith(uses, 'S').map((use) => `${use.step}.X`),
    ...stepsWith(uses, 'DS').map((use) => delayed(use.step, use.time)),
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
    for (const use of starts) {
      lines.push(
        ...guarded(`${use.step}.X AND NOT ${control}.${flag}`, [
          `${control}.${flag} := TRUE;`,
          `${control}.${flag}_T := TIME() + (${use.time});`,
        ]),
      )
    }
    const compare = qualifier === 'SD' ? '>=' : '<'
    terms.push(`(${control}.${flag} AND TIME() ${compare} ${control}.${flag}_T)`)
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
  return lines
}

/**
 * The Structured Text body of a planned chart. `_FIRST` TRUE with `X` FALSE before the step update comes only from the
 * initial value: the start-up activation. Step times are taken after the entry actions, which so see T = 0 (CODESYS).
 */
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
    'Left steps',
    plan.steps.flatMap(({ name }) => guarded(`${name}.X AND NOT ${name}._X`, [`${name}.T := T#0s;`])),
  )
  section(
    'Exit actions',
    stepCode('exit', (step) => `${step}.X AND NOT ${step}._X`),
  )
  section(
    'Steps',
    plan.steps.flatMap(({ name, initial }) => [
      ...(initial ? guarded(`${name}._FIRST AND NOT ${name}.X`, [`${name}._T := TIME();`]) : []),
      `${name}._FIRST := ${name}._X AND NOT ${name}.X;`,
      ...guarded(`${name}._FIRST`, [`${name}._TQ := TIME();`]),
      `${name}.X := ${name}._X;`,
    ]),
  )
  section(
    'Entry actions',
    stepCode('entry', (step) => `${step}._FIRST`),
  )
  section(
    'Step times',
    plan.steps.flatMap(({ name }) => guarded(`${name}.X`, [`${name}.T := TIME() - ${name}._T;`])),
  )
  section(
    'Active actions',
    stepCode('active', (step) => `${step}.X`),
  )

  const actions: string[] = []
  const calls: { target: string; control: string }[] = []
  for (const action of plan.namedActions) {
    if (action.mode === 'direct') actions.push(...directVariable(action))
    else if (action.mode === 'latch') actions.push(...latchedVariable(action))
    else if (action.control !== undefined) {
      actions.push(...controlledAction(action, action.control))
      if (action.kind !== 'block') continue
      actions.push(...guarded(`${action.control}.X AND NOT ${action.control}._X`, [`${action.target}();`]))
      calls.push({ target: action.target, control: action.control })
    }
  }
  for (const { target, control } of calls) actions.push(...guarded(`${control}._X`, [`${target}();`]))
  for (const action of plan.inlineActions) {
    actions.push(...guarded(INLINE_CONDITION[action.qualifier](action.step, action.time), statements(action.code)))
  }
  section('Actions', actions)

  section(
    'Transitions',
    plan.groups.flatMap((group) => {
      const inner: string[] = []
      group.arcs.forEach((arc, index) => {
        const close = endsInLineComment(arc.condition) ? '\n)' : ')'
        const condition = arc.conditionType === 'block' ? `${arc.condition}()` : `(${arc.condition}${close}`
        inner.push(...`${index === 0 ? 'IF' : 'ELSIF'} ${condition} THEN`.split('\n'))
        for (const source of group.sources) inner.push(`  ${source}._X := FALSE;`)
        for (const target of arc.targets) inner.push(`  ${target}._X := TRUE;`, `  ${target}._T := TIME();`)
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
    body = block.body.value.trim() === '' ? '' : reIndentText(block.body.value, 2)
  } else if (block.body.language === 'ld' || block.body.language === 'fbd') {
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
      [...parent.interface.variables, ...hoisted].map((variable) => variable.name),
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

/** The chart's variables plus the external declarations its blocks need (a global list a block alone uses). */
function withBlockExternals(variables: TranspileVariable[], blocks: TranspilePou[]): TranspileVariable[] {
  const names = new Set(variables.map((variable) => variable.name.toUpperCase()))
  const added: TranspileVariable[] = []
  for (const block of blocks) {
    for (const variable of block.interface.variables) {
      if (variable.class !== 'external' || names.has(variable.name.toUpperCase())) continue
      names.add(variable.name.toUpperCase())
      added.push(variable)
    }
  }
  return [...variables, ...added]
}

/** Emits an SFC POU and its blocks. Throws on chart errors and on needed variable names already taken. */
export function generateSfcPou(pou: TranspilePou, project: TranspileProject): ProgramChunk[] {
  if (pou.body.language !== 'sfc') {
    throw new Error(`generateSfcPou called with non-SFC body "${pou.body.language}"`)
  }
  const plan = planSfc(pou.body.value)
  if (plan.errors.length > 0) {
    throw new Error([...new Set(plan.errors.map((error) => error.message))].join(' '))
  }

  const blocks = project.pous.filter((candidate) => candidate.sfcBlock?.parent.toUpperCase() === pou.name.toUpperCase())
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

  const variables = withBlockExternals(merged.variables, blocks)
  const parent: TranspilePou = { ...pou, interface: { ...pou.interface, variables } }
  const hoisted: TranspileVariable[] = []
  const blockTexts = blocks.map((block) => blockText(block, parent, project, hoisted))
  const chunks = generateTextualPou(
    {
      ...parent,
      interface: { ...parent.interface, variables: [...variables, ...hoisted] },
      body: { language: 'st', value: generateSfcBody(plan) },
    },
    project,
  )
  return [...chunks, ...blockTexts.map((text): ProgramChunk => [text, []])]
}
