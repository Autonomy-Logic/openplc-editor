/** SFC chart model: tree of sequences and branches; edits keep step/transition alternation. */

import { replaceInStCode, stCodeMatches } from '../st-text/scan'

export const SFC_STEP_QUALIFIERS = ['entry', 'active', 'exit'] as const
export const SFC_IEC_QUALIFIERS = ['N', 'R', 'S', 'L', 'D', 'P', 'SD', 'DS', 'SL'] as const
export const SFC_TIMED_QUALIFIERS: readonly string[] = ['L', 'D', 'SD', 'DS', 'SL']

export type SfcQualifier = (typeof SFC_STEP_QUALIFIERS)[number] | (typeof SFC_IEC_QUALIFIERS)[number]

/** Action target: BOOL variable, inline ST or action block. */
export const SFC_ACTION_TYPES = ['variable', 'inline', 'block'] as const
export type SfcActionType = (typeof SFC_ACTION_TYPES)[number]

const INLINE_QUALIFIERS: readonly SfcQualifier[] = ['N', 'P', 'L', 'D', ...SFC_STEP_QUALIFIERS]

/**
 * The qualifiers an action of `type` can take: inline code has no stored state, so only N, P, L, D and step phases; a
 * variable takes no step phase, since entry, active and exit actions run code (CODESYS).
 */
export function sfcQualifiersFor(type: SfcActionType): readonly SfcQualifier[] {
  if (type === 'inline') return INLINE_QUALIFIERS
  return type === 'variable' ? SFC_IEC_QUALIFIERS : [...SFC_IEC_QUALIFIERS, ...SFC_STEP_QUALIFIERS]
}

/** `text` is the variable name, the inline code or the action block's name, by `type`. */
export type SfcAction = { id: string; qualifier: SfcQualifier; time: string; type: SfcActionType; text: string }

export const SFC_TRANSITION_TYPES = ['inline', 'block'] as const
export type SfcTransitionType = (typeof SFC_TRANSITION_TYPES)[number]

export const SFC_MAX_BRANCH_LINES = 16
/** Branches inside branches, counted from the chart's main sequence; the parser refuses deeper charts. */
export const SFC_MAX_BRANCH_DEPTH = 32

export type SfcStep = {
  kind: 'step'
  id: string
  name: string
  initial: boolean
  actions: SfcAction[]
}
/** `condition` is the inline expression or the transition block's name, by `type`. */
export type SfcTransition = { kind: 'transition'; id: string; type: SfcTransitionType; condition: string }
export type SfcJump = { kind: 'jump'; id: string; target: string }
export type SfcBranch = { kind: 'branch'; id: string; mode: 'alternative' | 'parallel'; lines: SfcSequence[] }

export type SfcElement = SfcStep | SfcTransition | SfcJump | SfcBranch
export type SfcSequence = SfcElement[]

export type SfcChart = { sequence: SfcSequence }

/** A sequence of the chart: the main one, or line `line` of branch `branchId`. */
export type SfcSequenceRef = { branchId: string | null; line: number }

export type SfcTool = 'step' | 'transition' | 'action' | 'alternative' | 'parallel' | 'jump'

/** Where a tool may be placed and what placing it there does. */
export type SfcPlacement =
  | { type: 'insert-pair'; tool: 'step'; ref: SfcSequenceRef; index: number }
  | { type: 'add-action'; stepId: string }
  | { type: 'branch-element'; mode: 'alternative' | 'parallel'; elementId: string }
  | { type: 'add-line'; branchId: string }
  | { type: 'add-jump'; ref: SfcSequenceRef }

export type SfcEditResult = { ok: true; chart: SfcChart; focusId?: string } | { ok: false; message: string }

type SlotKind = 'step' | 'transition'

let idCounter = 0
const newId = (prefix: string): string => `${prefix}-${Date.now().toString(36)}-${(idCounter++).toString(36)}`

/** Id for an element created outside these edits (e.g. parsed). */
export const newSfcId = newId

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

function isSfcSequence(value: unknown): value is SfcSequence {
  return (
    Array.isArray(value) &&
    value.every((element: unknown) => {
      if (!isRecord(element) || typeof element.id !== 'string') return false
      switch (element.kind) {
        case 'step':
          return typeof element.name === 'string' && Array.isArray(element.actions)
        case 'transition':
          return typeof element.condition === 'string'
        case 'jump':
          return typeof element.target === 'string'
        case 'branch':
          return Array.isArray(element.lines) && element.lines.every(isSfcSequence)
        default:
          return false
      }
    })
  )
}

/** Chart shape guard. */
export function isSfcChart(value: unknown): value is SfcChart {
  return isRecord(value) && isSfcSequence(value.sequence)
}

/** The slot an element occupies in the alternation; a jump occupies none. */
export function slotKind(element: SfcElement): SlotKind | null {
  switch (element.kind) {
    case 'step':
      return 'step'
    case 'transition':
      return 'transition'
    case 'branch':
      return element.mode === 'parallel' ? 'step' : 'transition'
    case 'jump':
      return null
    default: {
      const exhaustive: never = element
      return exhaustive
    }
  }
}

export function createInitialChart(): SfcChart {
  return {
    sequence: [
      { kind: 'step', id: newId('step'), name: 'Init', initial: true, actions: [] },
      { kind: 'transition', id: newId('trans'), type: 'inline', condition: 'TRUE' },
      { kind: 'jump', id: newId('jump'), target: 'Init' },
    ],
  }
}

function walk(sequence: SfcSequence, visit: (element: SfcElement, sequence: SfcSequence, index: number) => void) {
  sequence.forEach((element, index) => {
    visit(element, sequence, index)
    if (element.kind === 'branch') element.lines.forEach((line) => walk(line, visit))
  })
}

export function allElements(chart: SfcChart): SfcElement[] {
  const found: SfcElement[] = []
  walk(chart.sequence, (element) => found.push(element))
  return found
}

export function findElement(
  chart: SfcChart,
  id: string,
): { element: SfcElement; sequence: SfcSequence; index: number } | undefined {
  let found: { element: SfcElement; sequence: SfcSequence; index: number } | undefined
  walk(chart.sequence, (element, sequence, index) => {
    if (element.id === id) found = { element, sequence, index }
  })
  return found
}

/** The sequence an element sits in and its index there. */
export function locateElement(chart: SfcChart, id: string): { ref: SfcSequenceRef; index: number } | undefined {
  const found = findElement(chart, id)
  if (!found) return undefined
  if (found.sequence === chart.sequence) return { ref: { branchId: null, line: 0 }, index: found.index }
  for (const element of allElements(chart)) {
    if (element.kind !== 'branch') continue
    const line = element.lines.indexOf(found.sequence)
    if (line >= 0) return { ref: { branchId: element.id, line }, index: found.index }
  }
  return undefined
}

function sequenceOf(chart: SfcChart, ref: SfcSequenceRef): SfcSequence | undefined {
  if (ref.branchId === null) return chart.sequence
  const branch = findElement(chart, ref.branchId)?.element
  return branch?.kind === 'branch' ? branch.lines[ref.line] : undefined
}

/** The slot kind a sequence starts with: a transition for an alternative line, a step otherwise. */
function startKind(chart: SfcChart, ref: SfcSequenceRef): SlotKind {
  if (ref.branchId === null) return 'step'
  const branch = findElement(chart, ref.branchId)?.element
  return branch?.kind === 'branch' && branch.mode === 'alternative' ? 'transition' : 'step'
}

function nextName(chart: SfcChart, prefix: string): string {
  const names = new Set<string>()
  for (const element of allElements(chart)) {
    if (element.kind === 'step') names.add(element.name.toUpperCase())
  }
  let n = 0
  while (names.has(`${prefix}${n}`.toUpperCase())) n++
  return `${prefix}${n}`
}

const newStep = (chart: SfcChart): SfcStep => ({
  kind: 'step',
  id: newId('step'),
  name: nextName(chart, 'Step'),
  initial: false,
  actions: [],
})
const newTransition = (): SfcTransition => ({
  kind: 'transition',
  id: newId('trans'),
  type: 'inline',
  condition: 'TRUE',
})

/** Valid places for `tool`; other drops are refused. */
export function placementsFor(chart: SfcChart, tool: SfcTool): SfcPlacement[] {
  const placements: SfcPlacement[] = []

  const visitSequence = (sequence: SfcSequence, ref: SfcSequenceRef, depth: number) => {
    const canBranch = depth < SFC_MAX_BRANCH_DEPTH
    const last = sequence[sequence.length - 1]
    const endsInJump = last?.kind === 'jump'

    if (tool === 'step') {
      const gaps = endsInJump ? sequence.length - 1 : sequence.length
      for (let index = 0; index <= gaps; index++) placements.push({ type: 'insert-pair', tool, ref, index })
    }
    if (tool === 'jump' && !endsInJump) {
      const inParallel = ref.branchId !== null && startKind(chart, ref) === 'step'
      if (!inParallel) placements.push({ type: 'add-jump', ref })
    }

    sequence.forEach((element, index) => {
      if (tool === 'action' && element.kind === 'step') placements.push({ type: 'add-action', stepId: element.id })
      if (tool === 'transition' || tool === 'alternative') {
        if (element.kind === 'transition' && canBranch)
          placements.push({ type: 'branch-element', mode: 'alternative', elementId: element.id })
        if (element.kind === 'branch' && element.mode === 'alternative')
          placements.push({ type: 'add-line', branchId: element.id })
      }
      if (tool === 'alternative' && element.kind === 'step') {
        const before = sequence[index - 1]
        const after = sequence[index + 1]
        const isInitial = element.kind === 'step' && element.initial
        if (canBranch && !isInitial && before?.kind === 'transition' && after?.kind === 'transition')
          placements.push({ type: 'branch-element', mode: 'alternative', elementId: element.id })
      }
      if (tool === 'parallel') {
        const isInitial = element.kind === 'step' && element.initial
        if (canBranch && element.kind === 'step' && !isInitial)
          placements.push({ type: 'branch-element', mode: 'parallel', elementId: element.id })
        if (element.kind === 'branch' && element.mode === 'parallel')
          placements.push({ type: 'add-line', branchId: element.id })
      }
      if (element.kind === 'branch') {
        element.lines.forEach((line, lineIndex) =>
          visitSequence(line, { branchId: element.id, line: lineIndex }, depth + 1),
        )
      }
    })
  }

  visitSequence(chart.sequence, { branchId: null, line: 0 }, 0)
  return placements
}

const clone = (chart: SfcChart): SfcChart => structuredClone(chart)

/** Applies a placement returned by `placementsFor`. */
export function applyPlacement(source: SfcChart, placement: SfcPlacement): SfcEditResult {
  const chart = clone(source)
  switch (placement.type) {
    case 'insert-pair': {
      const sequence = sequenceOf(chart, placement.ref)
      if (!sequence) return { ok: false, message: 'This position no longer exists.' }
      const first = startKind(chart, placement.ref)
      const expected: SlotKind = placement.index % 2 === 0 ? first : first === 'step' ? 'transition' : 'step'
      const stepLike = newStep(chart)
      const pair: SfcElement[] = expected === 'step' ? [stepLike, newTransition()] : [newTransition(), stepLike]
      sequence.splice(placement.index, 0, ...pair)
      return { ok: true, chart, focusId: stepLike.id }
    }
    case 'add-action': {
      const step = findElement(chart, placement.stepId)?.element
      if (step?.kind !== 'step') return { ok: false, message: 'An action belongs to a step.' }
      const action: SfcAction = { id: newId('action'), qualifier: 'N', time: '', type: 'variable', text: '' }
      step.actions.push(action)
      return { ok: true, chart, focusId: action.id }
    }
    case 'branch-element': {
      const found = findElement(chart, placement.elementId)
      if (!found) return { ok: false, message: 'This element no longer exists.' }
      const { element, sequence, index } = found
      if (branchDepth(chart, element.id) >= SFC_MAX_BRANCH_DEPTH)
        return { ok: false, message: `Branches nest at most ${SFC_MAX_BRANCH_DEPTH} levels deep.` }
      if (placement.mode === 'parallel') {
        const added = newStep(chart)
        const branch: SfcBranch = { kind: 'branch', id: newId('branch'), mode: 'parallel', lines: [[element], [added]] }
        sequence.splice(index, 1, branch)
        return { ok: true, chart, focusId: added.id }
      }
      const added = newTransition()
      if (element.kind === 'transition') {
        const branch: SfcBranch = {
          kind: 'branch',
          id: newId('branch'),
          mode: 'alternative',
          lines: [[element], [added]],
        }
        sequence.splice(index, 1, branch)
        return { ok: true, chart, focusId: added.id }
      }
      const before = sequence[index - 1]
      const after = sequence[index + 1]
      if (before?.kind !== 'transition' || after?.kind !== 'transition')
        return { ok: false, message: 'An alternative branch has to start and end with a transition.' }
      const branch: SfcBranch = {
        kind: 'branch',
        id: newId('branch'),
        mode: 'alternative',
        lines: [[before, element, after], [added]],
      }
      sequence.splice(index - 1, 3, branch)
      return { ok: true, chart, focusId: added.id }
    }
    case 'add-line': {
      const branch = findElement(chart, placement.branchId)?.element
      if (branch?.kind !== 'branch') return { ok: false, message: 'This branch no longer exists.' }
      const added = branch.mode === 'parallel' ? newStep(chart) : newTransition()
      branch.lines.push([added])
      return { ok: true, chart, focusId: added.id }
    }
    case 'add-jump': {
      const sequence = sequenceOf(chart, placement.ref)
      if (!sequence) return { ok: false, message: 'This position no longer exists.' }
      const last = sequence[sequence.length - 1]
      const initial = allElements(chart).find((element) => element.kind === 'step' && element.initial)
      const jump: SfcJump = {
        kind: 'jump',
        id: newId('jump'),
        target: initial?.kind === 'step' ? initial.name : '',
      }
      if (last && slotKind(last) === 'step') sequence.push(newTransition())
      sequence.push(jump)
      return { ok: true, chart, focusId: jump.id }
    }
    default: {
      const exhaustive: never = placement
      return exhaustive
    }
  }
}

/** Replaces a branch left with one line by that line's elements. */
function collapseBranch(chart: SfcChart, branchId: string) {
  const found = findElement(chart, branchId)
  if (found?.element.kind !== 'branch' || found.element.lines.length !== 1) return
  found.sequence.splice(found.index, 1, ...found.element.lines[0])
}

/** How many branches hold the element `id`; 0 in the main sequence. */
export function branchDepth(chart: SfcChart, id: string): number {
  const found = findElement(chart, id)
  let depth = 0
  let owner = found ? branchOwning(chart, found.sequence) : undefined
  while (owner) {
    depth++
    const parent = findElement(chart, owner.id)
    owner = parent ? branchOwning(chart, parent.sequence) : undefined
  }
  return depth
}

/** Every element inside a branch, at any depth. */
function elementsIn(branch: SfcBranch): SfcElement[] {
  return branch.lines.flatMap((line) => allElements({ sequence: line }))
}

function branchOwning(chart: SfcChart, sequence: SfcSequence): SfcBranch | undefined {
  return allElements(chart).find(
    (element): element is SfcBranch => element.kind === 'branch' && element.lines.includes(sequence),
  )
}

/** Removes an element together with what the alternation requires, or refuses. */
export function deleteElement(source: SfcChart, id: string): SfcEditResult {
  const chart = clone(source)
  const found = findElement(chart, id)
  if (!found) return { ok: false, message: 'Nothing to delete.' }
  const { element, sequence, index } = found
  const owner = branchOwning(chart, sequence)

  const removeWholeLine = (): SfcEditResult => {
    if (!owner) return { ok: false, message: 'The chart needs at least one step.' }
    const rest = owner.lines.filter((line) => line !== sequence)
    const place = findElement(chart, owner.id)
    const ownerLast = place !== undefined && place.index === place.sequence.length - 1
    if (rest.length === 1 && rest[0][rest[0].length - 1]?.kind === 'jump' && !ownerLast)
      return { ok: false, message: 'The other line ends in a jump and cannot replace the branch.' }
    owner.lines.splice(owner.lines.indexOf(sequence), 1)
    collapseBranch(chart, owner.id)
    return { ok: true, chart }
  }

  if (element.kind === 'jump') {
    sequence.splice(index, 1)
    return { ok: true, chart }
  }

  if (element.kind === 'branch') {
    const last = index === sequence.length - 1
    const kept = element.lines.find((line) => last || line[line.length - 1]?.kind !== 'jump')
    if (!kept) return { ok: false, message: 'Every line of this branch ends in a jump: delete a line first.' }
    sequence.splice(index, 1, ...kept)
    return keepInitialStep(chart)
  }

  if (sequence.length === 1) return removeWholeLine()

  const before = sequence[index - 1]
  const after = sequence[index + 1]

  if (element.kind === 'transition') {
    if (after?.kind === 'jump' && index >= 1 && !owner) {
      sequence.splice(index, 2)
      return { ok: true, chart }
    }
    return { ok: false, message: 'A transition is removed with its step: delete the step instead.' }
  }

  if (after?.kind === 'transition') sequence.splice(index, 2)
  else if (before?.kind === 'transition') sequence.splice(index - 1, 2)
  else return { ok: false, message: 'This step cannot be removed without breaking the chart.' }

  if (sequence.length === 0) return removeWholeLine()

  return keepInitialStep(chart)
}

/** Makes the first step of the main sequence initial when the edit removed the initial step. */
function keepInitialStep(chart: SfcChart): SfcEditResult {
  const steps = allElements(chart).filter((candidate): candidate is SfcStep => candidate.kind === 'step')
  if (steps.length === 0) return { ok: false, message: 'The chart needs at least one step.' }
  if (!steps.some((step) => step.initial)) {
    const first = chart.sequence.find((candidate): candidate is SfcStep => candidate.kind === 'step')
    if (!first) return { ok: false, message: 'The initial step cannot be removed here.' }
    first.initial = true
  }
  return { ok: true, chart }
}

export function deleteAction(source: SfcChart, stepId: string, actionId: string): SfcChart {
  const chart = clone(source)
  const step = findElement(chart, stepId)?.element
  if (step?.kind === 'step') step.actions = step.actions.filter((action) => action.id !== actionId)
  return chart
}

/** Changes one element in a copy of the chart. */
export function updateElement(source: SfcChart, id: string, change: (element: SfcElement) => void): SfcChart {
  const chart = clone(source)
  const found = findElement(chart, id)
  if (found) change(found.element)
  return chart
}

/**
 * Points every action or transition that uses the block `oldName` at `newName`; the same chart when none does. A
 * reference may be stored with its call parentheses (`Fill()`) and surrounding spaces.
 */
export function renameBlockReferences(
  source: SfcChart,
  kind: 'action' | 'transition',
  oldName: string,
  newName: string,
): SfcChart {
  const rename = (text: string): string | undefined => {
    const match = /^(\s*)([A-Za-z_]\w*)(\s*(?:\(\s*\))?\s*)$/.exec(text)
    return match && match[2].toUpperCase() === oldName.toUpperCase() ? `${match[1]}${newName}${match[3]}` : undefined
  }
  const chart = clone(source)
  let changed = false
  for (const element of allElements(chart)) {
    if (kind === 'transition' && element.kind === 'transition' && element.type === 'block') {
      const renamed = rename(element.condition)
      if (renamed !== undefined) {
        element.condition = renamed
        changed = true
      }
    }
    if (kind === 'action' && element.kind === 'step') {
      for (const action of element.actions) {
        const renamed = action.type === 'block' ? rename(action.text) : undefined
        if (renamed === undefined) continue
        action.text = renamed
        changed = true
      }
    }
  }
  return changed ? chart : source
}

/**
 * Whole-word, case-insensitive uses of a variable name; a name after `.` is a member, not the variable. Callers match
 * it in code only (`stCodeMatches`), so a name inside a string or comment is not a use.
 */
export const variableNamePattern = (name: string): RegExp =>
  new RegExp(`(?<![\\w.])${name.replace(/[^\w]/g, '')}(?!\\w)`, 'gi')

/** The texts of a chart that can name variables: variable targets, inline code, inline conditions and durations. */
function variableTexts(chart: SfcChart): { get: () => string; set: (text: string) => void }[] {
  const texts: { get: () => string; set: (text: string) => void }[] = []
  for (const element of allElements(chart)) {
    if (element.kind === 'transition' && element.type === 'inline') {
      texts.push({ get: () => element.condition, set: (text) => (element.condition = text) })
    }
    if (element.kind === 'step') {
      for (const action of element.actions) {
        texts.push({ get: () => action.time, set: (text) => (action.time = text) })
        if (action.type === 'block') continue
        texts.push({ get: () => action.text, set: (text) => (action.text = text) })
      }
    }
  }
  return texts
}

/** How many times the chart's own text names the variable `name`. */
export function countVariableReferences(chart: SfcChart, name: string): number {
  return variableTexts(chart).reduce(
    (count, text) => count + stCodeMatches(text.get(), variableNamePattern(name)).length,
    0,
  )
}

/** Renames the variable `oldName` in the chart's own text; the same chart when it is not named. */
export function renameVariableReferences(source: SfcChart, oldName: string, newName: string): SfcChart {
  const chart = clone(source)
  let changed = false
  for (const text of variableTexts(chart)) {
    const renamed = replaceInStCode(text.get(), variableNamePattern(oldName), newName)
    if (renamed === text.get()) continue
    text.set(renamed)
    changed = true
  }
  return changed ? chart : source
}

export function setInitialStep(source: SfcChart, id: string): SfcEditResult {
  const chart = clone(source)
  const found = findElement(chart, id)
  if (found?.element.kind !== 'step') return { ok: false, message: 'Only a step can be the initial step.' }
  let owner = branchOwning(chart, found.sequence)
  while (owner) {
    if (owner.mode === 'parallel')
      return { ok: false, message: 'The initial step must not be placed inside a parallel branch.' }
    const parent = findElement(chart, owner.id)
    owner = parent ? branchOwning(chart, parent.sequence) : undefined
  }
  for (const element of allElements(chart)) if (element.kind === 'step') element.initial = element.id === id
  return { ok: true, chart }
}

/**
 * Switches a branch between alternative and parallel, adding the steps or transitions each line then needs. Turned
 * alternative, the first line keeps the transitions that stood before and after the parallel branch.
 */
export function convertBranch(source: SfcChart, branchId: string): SfcEditResult {
  const chart = clone(source)
  const found = findElement(chart, branchId)
  if (found?.element.kind !== 'branch') return { ok: false, message: 'This branch no longer exists.' }
  const branch = found.element
  const { sequence, index } = found
  const toParallel = branch.mode === 'alternative'

  if (toParallel) {
    if (branch.lines.some((line) => line[line.length - 1]?.kind === 'jump'))
      return { ok: false, message: 'A line that ends in a jump cannot be part of a parallel branch.' }
    if (elementsIn(branch).some((element) => element.kind === 'step' && element.initial))
      return { ok: false, message: 'The initial step must not be placed inside a parallel branch.' }
    for (const line of branch.lines) {
      line.unshift(newStep(chart))
      line.push(newStep(chart))
    }
    branch.mode = 'parallel'
    sequence.splice(index, 1, newTransition(), branch, newTransition())
  } else {
    const hasInitial = branch.lines.flat().some((element) => element.kind === 'step' && element.initial)
    if (hasInitial) return { ok: false, message: 'The initial step cannot move into this branch.' }
    const before = sequence[index - 1]
    const after = sequence[index + 1]
    branch.lines.forEach((line, lineIndex) => {
      line.unshift(lineIndex === 0 && before?.kind === 'transition' ? before : newTransition())
      line.push(lineIndex === 0 && after?.kind === 'transition' ? after : newTransition())
    })
    branch.mode = 'alternative'
    const replaceFrom = before?.kind === 'transition' ? index - 1 : index
    const replaceCount = 1 + (before?.kind === 'transition' ? 1 : 0) + (after?.kind === 'transition' ? 1 : 0)
    const replacement: SfcElement[] = []
    if (before?.kind !== 'transition') replacement.push(newStep(chart))
    replacement.push(branch)
    if (after?.kind !== 'transition') replacement.push(newStep(chart))
    sequence.splice(replaceFrom, replaceCount, ...replacement)
  }
  return { ok: true, chart }
}

/** Sets how many lines a branch has: new lines are added at the right, lines beyond `count` are removed. */
export function setBranchLineCount(source: SfcChart, branchId: string, count: number): SfcEditResult {
  const chart = clone(source)
  const branch = findElement(chart, branchId)?.element
  if (branch?.kind !== 'branch') return { ok: false, message: 'This branch no longer exists.' }
  if (!Number.isInteger(count) || count < 2 || count > SFC_MAX_BRANCH_LINES)
    return { ok: false, message: `A branch has between 2 and ${SFC_MAX_BRANCH_LINES} lines.` }
  let removesInitial = false
  for (const line of branch.lines.slice(count)) {
    walk(line, (element) => {
      if (element.kind === 'step' && element.initial) removesInitial = true
    })
  }
  if (removesInitial) return { ok: false, message: 'The line with the initial step cannot be removed.' }
  branch.lines.splice(count)
  while (branch.lines.length < count) branch.lines.push([branch.mode === 'parallel' ? newStep(chart) : newTransition()])
  return { ok: true, chart }
}

/** Structure problems of a chart; empty when valid. */
export function structureProblems(chart: SfcChart): string[] {
  const problems = alternationProblems(chart)
  const initialSteps = allElements(chart).filter((element) => element.kind === 'step' && element.initial)
  if (initialSteps.length !== 1) problems.push(`expected one initial step, found ${initialSteps.length}`)
  return problems
}

/** Where steps and transitions fail to alternate, or a jump is not last; empty when they do. */
export function alternationProblems(chart: SfcChart): string[] {
  const problems: string[] = []
  const check = (sequence: SfcSequence, first: SlotKind, where: string) => {
    let expected = first
    sequence.forEach((element, index) => {
      if (element.kind === 'jump') {
        if (index !== sequence.length - 1) problems.push(`${where}: jump before the end`)
        if (expected !== 'step') problems.push(`${where}: jump not preceded by a transition`)
        return
      }
      if (slotKind(element) !== expected) problems.push(`${where}[${index}]: expected a ${expected}`)
      expected = expected === 'step' ? 'transition' : 'step'
      if (element.kind === 'branch') {
        const lineStart: SlotKind = element.mode === 'parallel' ? 'step' : 'transition'
        element.lines.forEach((line, lineIndex) => {
          check(line, lineStart, `${element.id}/${lineIndex}`)
          const last = line[line.length - 1]
          if (last && last.kind !== 'jump' && slotKind(last) !== lineStart)
            problems.push(`${element.id}/${lineIndex}: wrong last element`)
        })
      }
    })
  }
  check(chart.sequence, 'step', 'main')
  return problems
}
