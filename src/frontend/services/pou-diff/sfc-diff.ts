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

/** How the agent's chart differs from the live one, element by element. */
export interface SfcDiff {
  /** The mark of each added, changed or removed element, action and branch of `chart`, by id. */
  marks: ReadonlyMap<string, SfcDiffMark>
  /** The live text of each changed element and action, by id of its agent version. */
  before: ReadonlyMap<string, string>
  /**
   * For display only: the agent's chart with every element, action and branch line it removed put back where it
   * was, under a new id marked removed. It need not be a valid chart.
   */
  chart: SfcChart
}

/** Live id to agent id of each live element, action and branch the agent's chart still has in place. */
type Pairs = Map<string, string>

interface Collected {
  marks: Map<string, SfcDiffMark>
  before: Map<string, string>
  pairs: Pairs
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
function diffActions(live: readonly SfcAction[], agent: readonly SfcAction[], out: Collected): void {
  const left = [...live]
  const take = (match: (action: SfcAction) => boolean): SfcAction | undefined => {
    const at = left.findIndex(match)
    return at === -1 ? undefined : left.splice(at, 1)[0]
  }
  const pending: SfcAction[] = []
  for (const action of agent) {
    const same = take((candidate) => sfcActionText(candidate) === sfcActionText(action))
    if (same) out.pairs.set(same.id, action.id)
    else pending.push(action)
  }
  for (const action of pending) {
    const old = take((candidate) => candidate.type === action.type && upper(candidate.text) === upper(action.text))
    out.marks.set(action.id, old ? 'modified' : 'added')
    if (!old) continue
    out.before.set(action.id, sfcActionText(old))
    out.pairs.set(old.id, action.id)
  }
}

/**
 * The difference between the live chart and the agent's, by what stays the same when a chart is read again: a step
 * by its name, a transition by the steps it leads from and to (else by its condition), a jump by its transition and
 * target, an action by its line within its step, a branch by the first elements of its lines.
 */
export function sfcChartDiff(live: SfcChart | undefined, agent: SfcChart): SfcDiff {
  const out: Collected = { marks: new Map(), before: new Map(), pairs: new Map() }
  const liveIds = identities(live ?? { sequence: [] })
  const agentIds = identities(agent)
  const liveElements = live ? allElements(live) : []

  // Steps and their actions.
  for (const [name, step] of agentIds.steps) {
    const old = liveIds.steps.get(name)
    if (!old) {
      out.marks.set(step.id, 'added')
      for (const action of step.actions) out.marks.set(action.id, 'added')
      continue
    }
    out.pairs.set(old.id, step.id)
    if (old.initial !== step.initial) {
      out.marks.set(step.id, 'modified')
      out.before.set(step.id, sfcElementText(old))
    }
    diffActions(old.actions, step.actions, out)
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
    out.pairs.set(old.id, transition.id)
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
    if (old) {
      unmatched.delete(old.id)
      out.pairs.set(old.id, transition.id)
    } else moved.push(transition)
  }
  // Moved: drawn removed where it was and added where it is now.
  for (const transition of moved) {
    const old = liveTransitions.find(
      (candidate) => unmatched.has(candidate.id) && sfcElementText(candidate) === sfcElementText(transition),
    )
    if (old) unmatched.delete(old.id)
    out.marks.set(transition.id, 'added')
    if (old) out.before.set(transition.id, `${sfcElementText(old)} (moved here)`)
  }

  // Jumps: by their transition and target, then by target alone.
  const liveJumps = liveElements.flatMap((element) => (element.kind === 'jump' ? [element] : []))
  const leftJumps = new Set(liveJumps.map((jump) => jump.id))
  const agentJumps = allElements(agent).flatMap((element) => (element.kind === 'jump' ? [element] : []))
  const unpaired = agentJumps.filter((jump) => {
    const key = agentIds.jumps.get(jump.id)
    const old = liveJumps.find((candidate) => leftJumps.has(candidate.id) && liveIds.jumps.get(candidate.id) === key)
    if (old) {
      leftJumps.delete(old.id)
      out.pairs.set(old.id, jump.id)
    }
    return !old
  })
  for (const jump of unpaired) {
    const old = liveJumps.find(
      (candidate) => leftJumps.has(candidate.id) && upper(candidate.target) === upper(jump.target),
    )
    if (old) {
      leftJumps.delete(old.id)
      out.pairs.set(old.id, jump.id)
    } else out.marks.set(jump.id, 'added')
  }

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
    out.pairs.set(best.branch.id, branch.id)
    const same = best.shared === starts.size && best.branch.lines.length === branch.lines.length
    if (!same) {
      out.marks.set(branch.id, 'modified')
      out.before.set(branch.id, branchText(best.branch))
    }
  }

  return { marks: out.marks, before: out.before, chart: mergedChart(live, agent, out) }
}

const REMOVED_ID = '::removed'

/** Places each removed item right after the nearest earlier live item the agent kept here (`null`: at the start). */
function placeRemoved<T extends { id: string }>(
  live: readonly T[],
  kept: (item: T) => string | undefined,
  copy: (item: T) => T,
): Map<string | null, T[]> {
  const after = new Map<string | null, T[]>()
  let anchor: string | null = null
  for (const item of live) {
    const here = kept(item)
    if (here !== undefined) {
      anchor = here
      continue
    }
    after.set(anchor, [...(after.get(anchor) ?? []), copy(item)])
  }
  return after
}

/** The agent's items with the removed live ones put back after their anchor. */
function interleave<T extends { id: string }>(
  agent: readonly T[],
  after: ReadonlyMap<string | null, T[]>,
  merge: (item: T) => T,
): T[] {
  const out = [...(after.get(null) ?? [])]
  for (const item of agent) out.push(merge(item), ...(after.get(item.id) ?? []))
  return out
}

/** The display-only chart of `sfcChartDiff`: the agent's chart with what it removed put back, marked removed. */
function mergedChart(live: SfcChart | undefined, agent: SfcChart, out: Collected): SfcChart {
  if (!live) return agent
  const livePair = new Map([...out.pairs].map(([liveId, agentId]) => [agentId, liveId]))
  const liveById = new Map<string, SfcElement>(allElements(live).map((element) => [element.id, element]))

  const removedAction = (action: SfcAction): SfcAction => {
    const id = `${action.id}${REMOVED_ID}`
    out.marks.set(id, 'removed')
    return { ...action, id }
  }
  const removedElement = (element: SfcElement): SfcElement => {
    const id = `${element.id}${REMOVED_ID}`
    out.marks.set(id, 'removed')
    if (element.kind === 'step') return { ...element, id, actions: element.actions.map(removedAction) }
    if (element.kind === 'branch')
      return { ...element, id, lines: element.lines.map((line) => line.map(removedElement)) }
    return { ...element, id }
  }

  const mergeStep = (step: SfcStep): SfcStep => {
    const old = liveById.get(livePair.get(step.id) ?? '')
    if (old?.kind !== 'step') return step
    const here = new Set(step.actions.map((action) => action.id))
    const after = placeRemoved(
      old.actions,
      (action) => {
        const paired = out.pairs.get(action.id)
        return paired !== undefined && here.has(paired) ? paired : undefined
      },
      removedAction,
    )
    return { ...step, actions: interleave(step.actions, after, (action) => action) }
  }

  const mergeBranch = (branch: SfcBranch): SfcBranch => {
    const old = liveById.get(livePair.get(branch.id) ?? '')
    if (old?.kind !== 'branch') return { ...branch, lines: branch.lines.map((line) => line.map(mergeElement)) }
    // A live line is kept by the agent line that holds the most of its elements.
    const lineOf = (line: SfcSequence): number | undefined => {
      let best: { at: number; shared: number } | undefined
      branch.lines.forEach((agentLine, at) => {
        const ids = new Set(agentLine.map((element) => element.id))
        const shared = line.filter((element) => ids.has(out.pairs.get(element.id) ?? '')).length
        if (shared > 0 && (!best || shared > best.shared)) best = { at, shared }
      })
      return best?.at
    }
    const keptBy = new Map<number, SfcSequence>()
    const keyed = old.lines.map((line, index) => ({ id: `${old.id}/${index}`, line }))
    const agentKeyed = branch.lines.map((line, index) => ({ id: `${branch.id}/${index}`, line }))
    const after = placeRemoved(
      keyed,
      (entry) => {
        const at = lineOf(entry.line)
        if (at === undefined || keptBy.has(at)) return undefined
        keptBy.set(at, entry.line)
        return `${branch.id}/${at}`
      },
      (entry) => ({ id: `${entry.id}${REMOVED_ID}`, line: entry.line.map(removedElement) }),
    )
    const lines = interleave(agentKeyed, after, (entry) => {
      const at = Number(entry.id.slice(branch.id.length + 1))
      const liveLine = keptBy.get(at)
      return liveLine ? { ...entry, line: mergeSequence(liveLine, entry.line) } : entry
    })
    return { ...branch, lines: lines.map((entry) => entry.line) }
  }

  const mergeElement = (element: SfcElement): SfcElement =>
    element.kind === 'step' ? mergeStep(element) : element.kind === 'branch' ? mergeBranch(element) : element

  const mergeSequence = (liveSequence: SfcSequence, agentSequence: SfcSequence): SfcSequence => {
    // Agent elements drawn inside a removed branch they were a line of.
    const absorbed = new Set<string>()
    // What the sequence holds, by the element of it that holds it: a new branch holds what it now wraps.
    const here = new Map<string, string>()
    for (const element of agentSequence) {
      here.set(element.id, element.id)
      if (element.kind === 'branch' && !livePair.has(element.id)) {
        for (const nested of allElements({ sequence: element.lines.flat() })) here.set(nested.id, element.id)
      }
    }
    const after = placeRemoved(
      liveSequence,
      (element) => {
        const paired = out.pairs.get(element.id)
        if (paired === undefined) return undefined
        const holder = here.get(paired)
        if (holder !== undefined) return holder
        // Kept elsewhere: drawn removed here, and added where it is now.
        if (!out.marks.has(paired)) out.marks.set(paired, 'added')
        return undefined
      },
      (element) => (element.kind === 'branch' ? unwrapped(element) : removedElement(element)),
    )
    const items = interleave(agentSequence, after, mergeElement)
    return items.filter((element) => !absorbed.has(element.id))

    /**
     * A removed branch, with the line the agent kept in this sequence drawn inside it as the agent has it, so that
     * line is not drawn twice; the other lines are drawn removed.
     */
    function unwrapped(branch: SfcBranch): SfcElement {
      const directPairs = (line: SfcSequence): number[] =>
        line.flatMap((element) => {
          const at = agentSequence.findIndex((candidate) => candidate.id === out.pairs.get(element.id))
          return at === -1 ? [] : [at]
        })
      const keptAt = branch.lines.findIndex((line) => directPairs(line).length > 0)
      if (keptAt === -1) return removedElement(branch)
      const positions = directPairs(branch.lines[keptAt])
      const kept = agentSequence.slice(Math.min(...positions), Math.max(...positions) + 1)
      for (const element of kept) absorbed.add(element.id)
      const id = `${branch.id}${REMOVED_ID}`
      out.marks.set(id, 'removed')
      return {
        ...branch,
        id,
        lines: branch.lines.map((line, index) =>
          index === keptAt ? mergeSequence(line, kept) : line.map(removedElement),
        ),
      }
    }
  }

  return { sequence: mergeSequence(live.sequence, agent.sequence) }
}
