import {
  allElements,
  type SfcAction,
  type SfcBranch,
  type SfcChart,
  type SfcElement,
  type SfcSequence,
  type SfcStep,
} from '../../../middleware/shared/utils/sfc-layout/model'
import { planSfc } from '../../../middleware/shared/utils/sfc-layout/plan'
import { printSfcChart } from '../../../middleware/shared/utils/sfc-layout/text'

export type SfcDiffMark = 'added' | 'removed' | 'modified'

/** An element or action of the live chart that the agent's chart no longer has, as one line of chart text. */
export interface SfcRemoved {
  text: string
  /** Where it was, for an action: the step that held it. */
  step?: string
}

/** How the agent's chart differs from the live one, element by element. */
export interface SfcDiff {
  /** The mark of each added or changed element, action and branch of the agent's chart, by id. */
  marks: ReadonlyMap<string, SfcDiffMark>
  /** The live text of each changed element and action, by id of its agent version. */
  before: ReadonlyMap<string, string>
  removed: readonly SfcRemoved[]
}

const upper = (text: string): string => text.trim().toUpperCase()

/** One line of chart text for an element, without its actions. */
export function sfcElementText(element: Exclude<SfcElement, { kind: 'branch' }>): string {
  const bare = element.kind === 'step' ? { ...element, actions: [] } : element
  return printSfcChart({ sequence: [bare] }).trim()
}

/** One line of chart text for an action. */
export function sfcActionText(action: SfcAction): string {
  const step: SfcStep = { kind: 'step', id: 'step', name: 'S', initial: false, actions: [action] }
  return (
    printSfcChart({ sequence: [step] })
      .split('\n')[1]
      ?.trim() ?? ''
  )
}

const branchText = (branch: SfcBranch): string =>
  `${branch.mode === 'parallel' ? 'PARALLEL' : 'ALTERNATIVE'} (${branch.lines.length} branches)`

/** What stays the same for an element across a parse: steps by name, transitions and jumps by where they lead. */
interface Identities {
  steps: Map<string, SfcStep>
  /** Each transition's arc: its source steps and the steps or jump target after it. */
  transitions: Map<string, string>
  jumps: Map<string, string>
  branches: Map<string, Set<string>>
}

function identities(chart: SfcChart): Identities {
  const plan = planSfc(chart)
  const transitions = new Map<string, string>()
  for (const group of plan.groups) {
    const from = group.sources.map(upper).sort().join(',')
    for (const arc of group.arcs)
      transitions.set(arc.transitionId, `${from}>${arc.targets.map(upper).sort().join(',')}`)
  }
  const steps = new Map<string, SfcStep>()
  const jumps = new Map<string, string>()
  const branches = new Map<string, Set<string>>()
  const firstKey = (line: SfcSequence): string => {
    const first = line[0]
    if (first?.kind === 'step') return `step:${upper(first.name)}`
    if (first?.kind === 'transition') return `trans:${transitions.get(first.id) ?? upper(first.condition)}`
    return first?.kind === 'jump' ? `jump:${upper(first.target)}` : ''
  }
  const walk = (sequence: SfcSequence): void => {
    sequence.forEach((element, index) => {
      if (element.kind === 'step') steps.set(upper(element.name), element)
      if (element.kind === 'jump') {
        const before = sequence[index - 1]
        const arc = before?.kind === 'transition' ? transitions.get(before.id) : undefined
        jumps.set(element.id, `${arc ?? ''}|${upper(element.target)}`)
      }
      if (element.kind === 'branch') {
        branches.set(element.id, new Set(element.lines.map(firstKey)))
        element.lines.forEach(walk)
      }
    })
  }
  walk(chart.sequence)
  return { steps, transitions, jumps, branches }
}

/** Pairs the agent's actions of a step with the live ones: same line first, then the same target with another qualifier. */
function diffActions(
  live: readonly SfcAction[],
  agent: readonly SfcAction[],
  step: string,
  out: { marks: Map<string, SfcDiffMark>; before: Map<string, string>; removed: SfcRemoved[] },
): void {
  const left = [...live]
  const take = (match: (action: SfcAction) => boolean): SfcAction | undefined => {
    const at = left.findIndex(match)
    return at === -1 ? undefined : left.splice(at, 1)[0]
  }
  const pending: SfcAction[] = []
  for (const action of agent) {
    if (!take((candidate) => sfcActionText(candidate) === sfcActionText(action))) pending.push(action)
  }
  for (const action of pending) {
    const old = take((candidate) => candidate.type === action.type && upper(candidate.text) === upper(action.text))
    out.marks.set(action.id, old ? 'modified' : 'added')
    if (old) out.before.set(action.id, sfcActionText(old))
  }
  for (const old of left) out.removed.push({ text: sfcActionText(old), step })
}

/**
 * The difference between the live chart and the agent's, by what stays the same when a chart is read again: a step
 * by its name, a transition by the steps it leads from and to (else by its condition), a jump by its transition and
 * target, an action by its line within its step, a branch by the first elements of its lines.
 */
export function sfcChartDiff(live: SfcChart | undefined, agent: SfcChart): SfcDiff {
  const removed: SfcRemoved[] = []
  const out = { marks: new Map<string, SfcDiffMark>(), before: new Map<string, string>(), removed }
  const liveIds = identities(live ?? { sequence: [] })
  const agentIds = identities(agent)
  const liveElements = live ? allElements(live) : []

  // Steps and their actions.
  const keptSteps = new Set<string>()
  for (const [name, step] of agentIds.steps) {
    const old = liveIds.steps.get(name)
    if (!old) {
      out.marks.set(step.id, 'added')
      for (const action of step.actions) out.marks.set(action.id, 'added')
      continue
    }
    keptSteps.add(name)
    if (old.initial !== step.initial) {
      out.marks.set(step.id, 'modified')
      out.before.set(step.id, sfcElementText(old))
    }
    diffActions(old.actions, step.actions, step.name, out)
  }
  for (const [name, old] of liveIds.steps) {
    if (keptSteps.has(name)) continue
    out.removed.push({ text: sfcElementText(old) })
    for (const action of old.actions) out.removed.push({ text: sfcActionText(action), step: old.name })
  }

  // Transitions: same arc, then the same condition elsewhere (it moved), else new.
  const liveTransitions = liveElements.flatMap((element) => (element.kind === 'transition' ? [element] : []))
  const unmatched = new Set(liveTransitions.map((transition) => transition.id))
  const arcOf = (id: string, ids: Identities) => ids.transitions.get(id)
  const pending = allElements(agent).flatMap((element) => (element.kind === 'transition' ? [element] : []))
  const later: typeof pending = []
  for (const transition of pending) {
    const arc = arcOf(transition.id, agentIds)
    const old = liveTransitions.find(
      (candidate) => unmatched.has(candidate.id) && arc !== undefined && arcOf(candidate.id, liveIds) === arc,
    )
    if (!old) {
      later.push(transition)
      continue
    }
    unmatched.delete(old.id)
    if (sfcElementText(old) !== sfcElementText(transition)) {
      out.marks.set(transition.id, 'modified')
      out.before.set(transition.id, sfcElementText(old))
    }
  }
  // A transition that leaves the same steps with the same condition is the same one, whatever follows it now.
  const sourcesOf = (id: string, ids: Identities): string | undefined => arcOf(id, ids)?.split('>')[0]
  const moved: typeof pending = []
  for (const transition of later) {
    const from = sourcesOf(transition.id, agentIds)
    const old = liveTransitions.find(
      (candidate) =>
        unmatched.has(candidate.id) &&
        from !== undefined &&
        sourcesOf(candidate.id, liveIds) === from &&
        sfcElementText(candidate) === sfcElementText(transition),
    )
    if (old) unmatched.delete(old.id)
    else moved.push(transition)
  }
  for (const transition of moved) {
    const old = liveTransitions.find(
      (candidate) => unmatched.has(candidate.id) && sfcElementText(candidate) === sfcElementText(transition),
    )
    if (old) unmatched.delete(old.id)
    out.marks.set(transition.id, old ? 'modified' : 'added')
    if (old) out.before.set(transition.id, `${sfcElementText(old)} (moved)`)
  }
  for (const old of liveTransitions) if (unmatched.has(old.id)) out.removed.push({ text: sfcElementText(old) })

  // Jumps: by their transition and target, then by target alone.
  const liveJumps = liveElements.flatMap((element) => (element.kind === 'jump' ? [element] : []))
  const leftJumps = new Set(liveJumps.map((jump) => jump.id))
  const agentJumps = allElements(agent).flatMap((element) => (element.kind === 'jump' ? [element] : []))
  const unpaired = agentJumps.filter((jump) => {
    const key = agentIds.jumps.get(jump.id)
    const old = liveJumps.find((candidate) => leftJumps.has(candidate.id) && liveIds.jumps.get(candidate.id) === key)
    if (old) leftJumps.delete(old.id)
    return !old
  })
  for (const jump of unpaired) {
    const old = liveJumps.find(
      (candidate) => leftJumps.has(candidate.id) && upper(candidate.target) === upper(jump.target),
    )
    if (old) leftJumps.delete(old.id)
    else out.marks.set(jump.id, 'added')
  }
  for (const old of liveJumps) if (leftJumps.has(old.id)) out.removed.push({ text: sfcElementText(old) })

  // Branches: the live branch of the same kind whose lines start the most alike.
  const liveBranches = liveElements.flatMap((element) => (element.kind === 'branch' ? [element] : []))
  const leftBranches = new Set(liveBranches.map((branch) => branch.id))
  for (const branch of allElements(agent)) {
    if (branch.kind !== 'branch') continue
    const starts = agentIds.branches.get(branch.id) ?? new Set<string>()
    let best: { branch: SfcBranch; shared: number } | undefined
    for (const old of liveBranches) {
      if (!leftBranches.has(old.id) || old.mode !== branch.mode) continue
      const shared = [...(liveIds.branches.get(old.id) ?? [])].filter((key) => starts.has(key)).length
      if (shared > 0 && (!best || shared > best.shared)) best = { branch: old, shared }
    }
    if (!best) {
      out.marks.set(branch.id, 'added')
      continue
    }
    leftBranches.delete(best.branch.id)
    const same = best.shared === starts.size && best.branch.lines.length === branch.lines.length
    if (!same) {
      out.marks.set(branch.id, 'modified')
      out.before.set(branch.id, branchText(best.branch))
    }
  }
  for (const old of liveBranches) if (leftBranches.has(old.id)) out.removed.push({ text: branchText(old) })

  return out
}
