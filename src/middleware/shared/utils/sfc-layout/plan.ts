/** Run-time plan of a chart: steps, transitions with source and target steps, action drive modes. */

import {
  alternationProblems,
  SFC_TIMED_QUALIFIERS,
  type SfcAction,
  type SfcBranch,
  type SfcChart,
  type SfcElement,
  type SfcSequence,
  type SfcStep,
} from './model'

export const SFC_STEP_TYPE = 'SFC_STEP'
export const SFC_ACTION_TYPE = 'SFC_ACTION'

/** Members of the built-in SFC types, in declaration order, as STruC++ declares them. */
export const SFC_RUNTIME_TYPE_FIELDS: Readonly<Record<string, ReadonlyArray<{ name: string; type: string }>>> = {
  [SFC_STEP_TYPE]: [
    { name: 'X', type: 'BOOL' },
    { name: 'T', type: 'TIME' },
    { name: '_X', type: 'BOOL' },
    { name: '_T', type: 'TIME' },
    { name: '_FIRST', type: 'BOOL' },
    { name: '_TQ', type: 'TIME' },
  ],
  [SFC_ACTION_TYPE]: [
    { name: 'X', type: 'BOOL' },
    { name: '_X', type: 'BOOL' },
    { name: '_STORED', type: 'BOOL' },
    { name: '_SD', type: 'BOOL' },
    { name: '_SL', type: 'BOOL' },
    { name: '_SD_T', type: 'TIME' },
    { name: '_SL_T', type: 'TIME' },
  ],
}

/** Initial value of the initial step variable: active, start-up activation pending. */
export const SFC_INITIAL_STEP_VALUE = '(_X := TRUE, _FIRST := TRUE)'

export type SfcPlanError = { message: string; elementId?: string }

export type SfcIecQualifier = 'N' | 'R' | 'S' | 'L' | 'D' | 'P' | 'SD' | 'DS' | 'SL'

export type SfcPlanStep = { id: string; name: string; initial: boolean }

/** One transition: it fires when every source step is active and its condition holds. */
export type SfcArc = {
  transitionId: string
  conditionType: 'inline' | 'block'
  condition: string
  targets: string[]
}

/** The transitions leaving the same steps, in priority order: at most one fires in a cycle. */
export type SfcArcGroup = { sources: string[]; arcs: SfcArc[] }

/** Code run by a step itself: once when it is entered, every cycle while active, once when it is left. */
export type SfcStepAction = {
  actionId: string
  step: string
  phase: 'entry' | 'active' | 'exit'
  type: 'inline' | 'block'
  text: string
}

export type SfcActionUse = { actionId: string; step: string; qualifier: SfcIecQualifier; time: string }

/**
 * Qualifier-driven variable or block. `direct`: OR of its steps; `latch`: state in the variable; `control`: state in
 * SFC_ACTION `control`.
 */
export type SfcNamedAction = {
  kind: 'variable' | 'block'
  target: string
  uses: SfcActionUse[]
  mode: 'direct' | 'latch' | 'control'
  control?: string
}

/** Code written in place under a qualifier that needs no memory. */
export type SfcInlineAction = {
  actionId: string
  step: string
  qualifier: 'N' | 'P' | 'L' | 'D'
  time: string
  code: string
}

export type SfcPlan = {
  steps: SfcPlanStep[]
  groups: SfcArcGroup[]
  stepActions: SfcStepAction[]
  namedActions: SfcNamedAction[]
  inlineActions: SfcInlineAction[]
  errors: SfcPlanError[]
}

export type SfcRuntimeVariable = {
  name: string
  type: typeof SFC_STEP_TYPE | typeof SFC_ACTION_TYPE
  initialValue?: string
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/
/** A variable, or a member or element of one: `Lamp`, `Tank.Level`, `Out[2]`. */
const VARIABLE_TARGET = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*|\[[^[\]]+\])*$/
const STATELESS_INLINE: readonly string[] = ['N', 'P', 'L', 'D']
const DIRECT_QUALIFIERS: readonly string[] = ['N', 'L', 'D']
const LATCH_QUALIFIERS: readonly string[] = ['S', 'R', 'DS']

/** The SFC_ACTION variable that keeps the state of an action block or of a variable driven by qualifiers. */
export function sfcActionControlName(target: string): string {
  return `_${target.trim().replace(/[^A-Za-z0-9_]/g, '_')}`
}

function isStepQualifier(qualifier: SfcAction['qualifier']): qualifier is 'entry' | 'active' | 'exit' {
  return qualifier === 'entry' || qualifier === 'active' || qualifier === 'exit'
}

type PendingArc = { sources: string[]; arc: SfcArc; jump: boolean }

class Planner {
  readonly errors: SfcPlanError[] = []
  readonly steps: SfcPlanStep[] = []
  readonly stepActions: SfcStepAction[] = []
  readonly inlineActions: SfcInlineAction[] = []
  private readonly pending: PendingArc[] = []
  private readonly named = new Map<string, SfcNamedAction>()

  fail(message: string, elementId?: string): void {
    this.errors.push(elementId === undefined ? { message } : { message, elementId })
  }

  private addStep(step: SfcStep): void {
    const name = step.name.trim()
    if (!IDENTIFIER.test(name)) {
      this.fail(`Step name '${step.name}' is not a valid name.`, step.id)
      return
    }
    if (this.steps.some((known) => known.name.toUpperCase() === name.toUpperCase())) {
      this.fail(`Step '${name}' appears more than once.`, step.id)
      return
    }
    this.steps.push({ id: step.id, name, initial: step.initial })
    for (const action of step.actions) this.addAction(name, action)
  }

  private addAction(step: string, action: SfcAction): void {
    const text = action.type === 'block' ? action.text.trim().replace(/\(\s*\)$/, '') : action.text.trim()
    const label = `Step '${step}'`
    if (text === '') {
      this.fail(`${label} has an empty action.`, action.id)
      return
    }
    if (action.type !== 'inline' && action.type !== 'variable' && !IDENTIFIER.test(text)) {
      this.fail(`${label}: '${text}' is not a valid action block name.`, action.id)
      return
    }
    const qualifier = action.qualifier
    if (action.type === 'variable' && !VARIABLE_TARGET.test(text)) {
      this.fail(`${label}: '${text}' is not a variable name.`, action.id)
      return
    }
    if (isStepQualifier(qualifier)) {
      if (action.type === 'variable') {
        this.fail(`${label}: an ${qualifier} action runs code, so it needs inline code or an action block.`, action.id)
        return
      }
      this.stepActions.push({ actionId: action.id, step, phase: qualifier, type: action.type, text })
      return
    }
    const time = action.time.trim()
    if (SFC_TIMED_QUALIFIERS.includes(qualifier) && time === '') {
      this.fail(`${label}: qualifier ${qualifier} needs a time.`, action.id)
      return
    }
    if (action.type === 'inline') {
      if (qualifier !== 'N' && qualifier !== 'P' && qualifier !== 'L' && qualifier !== 'D') {
        this.fail(
          `${label}: qualifier ${qualifier} needs an action block, so a step with R can name what it stops.`,
          action.id,
        )
        return
      }
      this.inlineActions.push({ actionId: action.id, step, qualifier, time, code: action.text })
      return
    }
    const key = `${action.type}:${text.toUpperCase()}`
    const known = this.named.get(key) ?? { kind: action.type, target: text, uses: [], mode: 'direct' }
    known.uses.push({ actionId: action.id, step, qualifier, time })
    this.named.set(key, known)
  }

  /** The steps a step-slot element activates first, or null when it does not start with a step. */
  private firstSteps(element: SfcElement | undefined): string[] | null {
    if (element === undefined) return null
    if (element.kind === 'step') return [element.name.trim()]
    if (element.kind !== 'branch' || element.mode !== 'parallel') return null
    const found: string[] = []
    for (const line of element.lines) {
      const first = this.firstSteps(line[0])
      if (first === null) {
        this.fail('Every line of a parallel branch must start with a step.', element.id)
        return null
      }
      found.push(...first)
    }
    return found
  }

  private lastSteps(branch: SfcBranch): string[] | null {
    const found: string[] = []
    for (const line of branch.lines) {
      const last = line[line.length - 1]
      if (last?.kind === 'jump') continue
      if (last?.kind === 'step') {
        found.push(last.name.trim())
        continue
      }
      const nested = last?.kind === 'branch' && last.mode === 'parallel' ? this.lastSteps(last) : null
      if (nested === null) {
        this.fail('Every line of a parallel branch must end with a step.', branch.id)
        return null
      }
      found.push(...nested)
    }
    return found
  }

  /** Steps entered after `sequence[index]`; `exit` at its end. A missing step or jump is reported on `reportTo`. */
  private successors(
    sequence: SfcSequence,
    index: number,
    exit: { targets: string[]; jump: boolean } | null,
    reportTo: string | null,
  ): { targets: string[]; jump: boolean } | null {
    const next = sequence[index + 1]
    if (next === undefined) {
      if (exit === null && reportTo !== null) this.fail('A transition needs a step or a jump after it.', reportTo)
      return exit
    }
    if (next.kind === 'jump') return { targets: [next.target.trim()], jump: true }
    const first = this.firstSteps(next)
    if (first === null) {
      if (reportTo !== null) this.fail('A transition needs a step or a jump after it.', reportTo)
      return null
    }
    return { targets: first, jump: false }
  }

  /** Plans `sequence`. `entry`: steps active before it; `exit`: what follows a trailing transition. */
  sequence(sequence: SfcSequence, entry: string[] | null, exit: { targets: string[]; jump: boolean } | null): void {
    let previous = entry
    sequence.forEach((element, index) => {
      switch (element.kind) {
        case 'step':
          this.addStep(element)
          previous = [element.name.trim()]
          return
        case 'jump':
          if (index === 0 || sequence[index - 1]?.kind === 'step') {
            this.fail('A jump needs a transition before it.', element.id)
          }
          previous = null
          return
        case 'transition': {
          const after = this.successors(sequence, index, exit, element.id)
          const condition = element.condition
            .trim()
            .replace(/^:=\s*/, '')
            .replace(/;\s*$/, '')
            .replace(element.type === 'block' ? /\(\s*\)$/ : /^$/, '')
            .trim()
          if (condition === '') {
            this.fail('A transition has no condition.', element.id)
          } else if (element.type === 'block' && !IDENTIFIER.test(condition)) {
            this.fail(`'${condition}' is not a valid transition block name.`, element.id)
          } else if (previous === null || previous.length === 0) {
            this.fail('A transition needs a step before it.', element.id)
          } else if (after !== null) {
            this.pending.push({
              sources: previous,
              arc: { transitionId: element.id, conditionType: element.type, condition, targets: after.targets },
              jump: after.jump,
            })
          }
          previous = null
          return
        }
        case 'branch': {
          if (element.mode === 'parallel') {
            for (const line of element.lines) this.sequence(line, null, null)
            previous = this.lastSteps(element)
            return
          }
          const after = this.successors(sequence, index, exit, null)
          for (const line of element.lines) this.sequence(line, previous, after)
          previous = null
          return
        }
        default: {
          const exhaustive: never = element
          return exhaustive
        }
      }
    })
  }

  /**
   * The named actions with their drive modes and control variables, in code-point order (CODESYS's alphabetical order,
   * independent of the locale). A plain name keeps `_Name`; another target mapping to a taken name gets a numbered
   * suffix.
   */
  private namedActions(): SfcNamedAction[] {
    const actions = [...this.named.values()]
    for (const action of actions) {
      const qualifiers = action.uses.map((use) => use.qualifier)
      if (action.kind === 'block') {
        action.mode = 'control'
      } else if (qualifiers.every((qualifier) => DIRECT_QUALIFIERS.includes(qualifier))) {
        action.mode = 'direct'
      } else if (qualifiers.every((qualifier) => LATCH_QUALIFIERS.includes(qualifier))) {
        action.mode = 'latch'
      } else {
        action.mode = 'control'
      }
    }
    const taken = new Set(this.steps.map((step) => step.name.toUpperCase()))
    const controlled = actions.filter((action) => action.mode === 'control')
    const plain = controlled.filter((action) => IDENTIFIER.test(action.target))
    for (const action of plain) {
      action.control = sfcActionControlName(action.target)
      taken.add(action.control.toUpperCase())
    }
    const others = controlled.filter((action) => !IDENTIFIER.test(action.target))
    others.sort((a, b) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0))
    for (const action of others) {
      const base = sfcActionControlName(action.target)
      let name = base
      for (let n = 2; taken.has(name.toUpperCase()); n++) name = `${base}_${n}`
      action.control = name
      taken.add(name.toUpperCase())
    }
    return actions.sort((a, b) => {
      const left = a.target.toUpperCase()
      const right = b.target.toUpperCase()
      return left < right ? -1 : left > right ? 1 : 0
    })
  }

  finish(): SfcPlan {
    const canonical = new Map(this.steps.map((step) => [step.name.toUpperCase(), step.name]))
    const groups: SfcArcGroup[] = []
    for (const { sources, arc, jump } of this.pending) {
      const targets: string[] = []
      for (const target of arc.targets) {
        const name = canonical.get(target.toUpperCase())
        if (name !== undefined) targets.push(name)
        else if (jump) this.fail(`A jump names the step '${target}', which is not in the chart.`, arc.transitionId)
      }
      const from = sources.map((source) => canonical.get(source.toUpperCase()) ?? source)
      const key = from.map((source) => source.toUpperCase()).join('\u0000')
      const group = groups.find((known) => known.sources.map((s) => s.toUpperCase()).join('\u0000') === key)
      if (group === undefined) groups.push({ sources: from, arcs: [{ ...arc, targets }] })
      else group.arcs.push({ ...arc, targets })
    }

    const initial = this.steps.filter((step) => step.initial)
    if (initial.length === 0) this.fail('The chart has no initial step.')
    for (const extra of initial.slice(1)) {
      this.fail(`The chart has more than one initial step: '${initial[0].name}' and '${extra.name}'.`, extra.id)
    }

    const namedActions = this.namedActions()
    const taken = new Set(this.steps.map((step) => step.name.toUpperCase()))
    for (const action of namedActions) {
      if (action.control !== undefined && taken.has(action.control.toUpperCase())) {
        this.fail(`'${action.target}' needs the variable '${action.control}', which is the name of a step.`)
      }
    }

    return {
      steps: this.steps,
      groups,
      stepActions: this.stepActions,
      namedActions,
      inlineActions: this.inlineActions.filter((action) => STATELESS_INLINE.includes(action.qualifier)),
      errors: this.errors,
    }
  }
}

/** Reads the run-time behaviour off a chart. Problems that keep it from running come back in `errors`. */
export function planSfc(chart: SfcChart): SfcPlan {
  const planner = new Planner()
  if (alternationProblems(chart).length > 0) planner.fail('The steps and transitions of the chart do not alternate.')
  planner.sequence(chart.sequence, null, null)
  return planner.finish()
}

/** Variables a chart needs: SFC_STEP per step; SFC_ACTION per owned action block and stateful variable action. */
export function sfcRuntimeVariables(plan: SfcPlan, actionBlocks: readonly string[]): SfcRuntimeVariable[] {
  const variables: SfcRuntimeVariable[] = plan.steps.map((step) => ({
    name: step.name,
    type: SFC_STEP_TYPE,
    ...(step.initial ? { initialValue: SFC_INITIAL_STEP_VALUE } : {}),
  }))
  const seen = new Set(variables.map((variable) => variable.name.toUpperCase()))
  const add = (name: string): void => {
    if (seen.has(name.toUpperCase())) return
    seen.add(name.toUpperCase())
    variables.push({ name, type: SFC_ACTION_TYPE })
  }
  for (const block of actionBlocks) add(sfcActionControlName(block))
  for (const action of plan.namedActions) {
    if (action.control !== undefined) add(action.control)
  }
  return variables
}

/** How a caller's own variable type is read and written when the chart's variables are merged into its list. */
export type SfcVariableAccess<V> = {
  name: (variable: V) => string
  /** The variable's type name when it is an SFC runtime type, else undefined. */
  sfcType: (variable: V) => string | undefined
  create: (runtime: SfcRuntimeVariable) => V
  withInitialValue: (variable: V, initialValue: string | undefined) => V
}

/**
 * Merges the chart's runtime variables into `variables`: kept ones keep position and take the chart's initial value,
 * unneeded ones are dropped, missing ones appended. `conflicts`: names taken by other variables.
 */
export function mergeSfcRuntimeVariables<V>(
  variables: readonly V[],
  runtime: readonly SfcRuntimeVariable[],
  access: SfcVariableAccess<V>,
): { variables: V[]; conflicts: string[] } {
  const wanted = new Map(runtime.map((variable) => [variable.name.toUpperCase(), variable]))
  const merged: V[] = []
  const present = new Set<string>()
  const conflicts: string[] = []
  for (const variable of variables) {
    const key = access.name(variable).toUpperCase()
    const need = wanted.get(key)
    const type = access.sfcType(variable)
    if (need === undefined) {
      if (type === undefined) merged.push(variable)
      continue
    }
    present.add(key)
    if (type !== need.type) {
      merged.push(variable)
      conflicts.push(need.name)
      continue
    }
    merged.push(access.withInitialValue(variable, need.initialValue))
  }
  for (const need of runtime) {
    if (!present.has(need.name.toUpperCase())) merged.push(access.create(need))
  }
  return { variables: merged, conflicts }
}
