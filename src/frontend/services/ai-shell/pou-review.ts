import type { Edge, Node } from '@xyflow/react'

import type { OpenPLCStore } from '../../store'
import type { TabsProps } from '../../store/slices/tabs'
import { CreateEditorObjectFromTab } from '../../store/slices/tabs/utils'
import { createShadowStore } from './shadow-store'

export type DiffMark = 'added' | 'removed' | 'modified'

/** How a rung of the review diagram differs: `before` is the live version of a rung the agent changed. */
export type RungMark = DiffMark | 'before'

export interface RungReview {
  /** The id of the rung in the project, which a `before` copy shares with its changed rung. */
  rungId: string
  mark: RungMark
}

export interface VariableMark {
  name: string
  mark: DiffMark
  detail: string
}

/** One POU as the agent left it, in a store of its own that the editors draw read-only. */
export interface PouReview {
  pouName: string
  path: string
  language: string
  /** True while the POU exists only in the pending changes. */
  isNew: boolean
  store: OpenPLCStore
  /** Ladder: the mark of each changed rung of the review diagram, by the id it is drawn under. */
  rungs: ReadonlyMap<string, RungReview>
  /** Ladder and FBD: true when the diagram differs. */
  diagramChanged: boolean
  /** Textual POUs: the body on each side. */
  body?: { live: string; agent: string }
  variables: VariableMark[]
}

const POU_PATH = /^pous\/[^/]+\/([^/]+)\.[A-Za-z0-9]+$/
const BEFORE_SUFFIX = '::before'

/** The POU a project file path holds, or undefined for any other file. */
export function pouOfPath(path: string): string | undefined {
  return POU_PATH.exec(path)?.[1]
}

/** Classes the diagram editors draw on a changed element. */
export const DIFF_NODE_CLASS: Record<DiffMark, string> = {
  added: 'rounded ring-2 ring-green-500 bg-green-500/10',
  removed: 'rounded ring-2 ring-red-500 bg-red-500/10 opacity-70',
  modified: 'rounded ring-2 ring-yellow-500 bg-yellow-500/10',
}

const DIFF_EDGE_STROKE: Record<DiffMark, string> = { added: '#22c55e', removed: '#ef4444', modified: '#eab308' }

type Data = Record<string, unknown>
const record = (value: unknown): Data | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined
const text = (data: Data | undefined, key: string): string => {
  const value = data?.[key]
  return typeof value === 'string' ? value : ''
}

const MARKED_TYPES = new Set([
  'contact',
  'coil',
  'block',
  'input-variable',
  'output-variable',
  'inout-variable',
  'connector',
  'continuation',
  'comment',
])

/** What an element is, apart from where it sits: two elements with the same signature read the same. */
function signature(node: Node): string {
  const data = record(node.data)
  const variant = data?.variant
  const variantName = typeof variant === 'string' ? variant : text(record(variant), 'name')
  const order = typeof data?.executionOrder === 'number' ? data.executionOrder : 0
  return [node.type ?? '', variantName, text(record(data?.variable), 'name'), text(data, 'content'), order].join('|')
}

const marked = (node: Node, mark: DiffMark): Node => ({
  ...node,
  className: [node.className, DIFF_NODE_CLASS[mark]].filter(Boolean).join(' '),
})

/** Marks the elements of `nodes` that have no element with the same signature in `others`. */
function markUnmatched(nodes: readonly Node[], others: readonly Node[], mark: DiffMark): Node[] {
  const pool = new Map<string, number>()
  for (const node of others) pool.set(signature(node), (pool.get(signature(node)) ?? 0) + 1)
  return nodes.map((node) => {
    if (!MARKED_TYPES.has(node.type ?? '')) return node
    const key = signature(node)
    const left = pool.get(key) ?? 0
    if (left > 0) {
      pool.set(key, left - 1)
      return node
    }
    return marked(node, mark)
  })
}

/* ───────────────────────────── Ladder text ───────────────────────────── */

const RUNG_LINE = /^RUNG\s+([A-Za-z0-9_-]+)/
const END_LINE = /^END_(?:PROGRAM|FUNCTION_BLOCK|FUNCTION)\b/

interface LadderSections {
  head: string[]
  rungs: { id: string; lines: string[] }[]
  tail: string[]
}

/** A Ladder text file as its declarations, one block of lines per rung, and its closing lines. */
export function ladderSections(content: string): LadderSections {
  const lines = content.split('\n')
  let end = lines.length
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (END_LINE.test(lines[index] ?? '')) {
      end = index
      break
    }
  }
  const first = lines.findIndex((line, index) => index < end && RUNG_LINE.test(line))
  const head = lines.slice(0, first < 0 ? end : first)
  const rungs: LadderSections['rungs'] = []
  for (const line of first < 0 ? [] : lines.slice(first, end)) {
    const id = RUNG_LINE.exec(line)?.[1]
    if (id !== undefined) rungs.push({ id, lines: [line] })
    else rungs[rungs.length - 1]?.lines.push(line)
  }
  return { head, rungs, tail: lines.slice(end) }
}

const joinSections = ({ head, rungs, tail }: LadderSections): string =>
  [...head, ...rungs.flatMap((rung) => rung.lines), ...tail].join('\n')

/**
 * `base` with rung `rungId` as `source` has it: replaced, removed when `source` has no such rung, or inserted after
 * the nearest earlier rung both files have. With `declarations`, `base` also takes the declarations of `source`.
 */
export function withRungFrom(base: string, source: string, rungId: string, declarations: boolean): string {
  const target = ladderSections(base)
  const origin = ladderSections(source)
  const wanted = origin.rungs.find((rung) => rung.id === rungId)
  const at = target.rungs.findIndex((rung) => rung.id === rungId)
  let rungs = target.rungs
  if (!wanted) {
    rungs = rungs.filter((rung) => rung.id !== rungId)
  } else if (at >= 0) {
    rungs = rungs.map((rung, index) => (index === at ? wanted : rung))
  } else {
    const before = origin.rungs.slice(0, origin.rungs.indexOf(wanted)).map((rung) => rung.id)
    let after = -1
    for (const id of before) {
      const found = rungs.findIndex((rung) => rung.id === id)
      if (found >= 0) after = found
    }
    rungs = [...rungs.slice(0, after + 1), wanted, ...rungs.slice(after + 1)]
  }
  return joinSections({ head: declarations ? origin.head : target.head, rungs, tail: target.tail })
}

/* ───────────────────────────── review store ───────────────────────────── */

interface RungLike {
  id: string
  nodes: Node[]
}

function mergeRungs<R extends RungLike>(
  live: readonly R[],
  agent: readonly R[],
  liveText: string,
  agentText: string,
): { rungs: R[]; marks: Map<string, RungReview> } {
  const textOf = (content: string) =>
    new Map(ladderSections(content).rungs.map((rung) => [rung.id, rung.lines.join('\n')]))
  const liveBlocks = textOf(liveText)
  const agentBlocks = textOf(agentText)
  const liveById = new Map(live.map((rung) => [rung.id, rung]))
  const agentIds = new Set(agent.map((rung) => rung.id))
  const marks = new Map<string, RungReview>()

  // A removed rung is drawn before the next live rung the agent kept.
  const removedBefore = new Map<string | null, R[]>()
  let waiting: R[] = []
  for (const rung of live) {
    if (!agentIds.has(rung.id)) {
      waiting.push(rung)
      continue
    }
    if (waiting.length > 0) removedBefore.set(rung.id, waiting)
    waiting = []
  }
  if (waiting.length > 0) removedBefore.set(null, waiting)

  const rungs: R[] = []
  const pushRemoved = (anchor: string | null) => {
    for (const rung of removedBefore.get(anchor) ?? []) {
      marks.set(rung.id, { rungId: rung.id, mark: 'removed' })
      rungs.push(rung)
    }
  }
  for (const rung of agent) {
    pushRemoved(rung.id)
    const before = liveById.get(rung.id)
    if (!before) {
      marks.set(rung.id, { rungId: rung.id, mark: 'added' })
      rungs.push(rung)
    } else if (liveBlocks.get(rung.id) !== agentBlocks.get(rung.id)) {
      const beforeId = `${rung.id}${BEFORE_SUFFIX}`
      marks.set(beforeId, { rungId: rung.id, mark: 'before' })
      marks.set(rung.id, { rungId: rung.id, mark: 'modified' })
      rungs.push({ ...before, id: beforeId, nodes: markUnmatched(before.nodes, rung.nodes, 'removed') })
      rungs.push({ ...rung, nodes: markUnmatched(rung.nodes, before.nodes, 'added') })
    } else {
      rungs.push(rung)
    }
  }
  pushRemoved(null)
  return { rungs, marks }
}

interface DiagramLike {
  nodes: Node[]
  edges: Edge[]
}

const edgeKey = (edge: Edge): string =>
  [edge.source, edge.sourceHandle ?? '', edge.target, edge.targetHandle ?? ''].join('|')

const strokeEdge = (edge: Edge, mark: DiffMark): Edge => ({
  ...edge,
  style: { ...edge.style, stroke: DIFF_EDGE_STROKE[mark], strokeWidth: 2 },
})

/** The agent's diagram with its new and changed elements marked, and the elements it removed drawn where they were. */
function mergeDiagram<D extends DiagramLike>(live: D | undefined, agent: D): { diagram: D; changed: boolean } {
  const liveNodes = live?.nodes ?? []
  const liveById = new Map(liveNodes.map((node) => [node.id, node]))
  const agentIds = new Set(agent.nodes.map((node) => node.id))
  const pool = new Map<string, Node[]>()
  for (const node of liveNodes) {
    if (agentIds.has(node.id)) continue
    pool.set(signature(node), [...(pool.get(signature(node)) ?? []), node])
  }
  let changed = false
  const renamed = new Map<string, string>()
  const replaced = new Set<string>()
  // An element of the same kind in the same place as one the agent removed took its place: it reads as changed.
  const samePlace = (node: Node): Node | undefined =>
    [...pool.values()]
      .flat()
      .find(
        (old) =>
          !replaced.has(old.id) &&
          old.type === node.type &&
          Math.abs(old.position.x - node.position.x) < 1 &&
          Math.abs(old.position.y - node.position.y) < 1,
      )
  const nodes = agent.nodes.map((node) => {
    const before = liveById.get(node.id)
    if (before) {
      if (signature(before) === signature(node)) return node
      changed = true
      return marked(node, 'modified')
    }
    const twin = pool.get(signature(node))?.find((old) => !replaced.has(old.id))
    if (twin) {
      replaced.add(twin.id)
      renamed.set(twin.id, node.id)
      return node
    }
    changed = true
    const old = samePlace(node)
    if (!old) return marked(node, 'added')
    replaced.add(old.id)
    renamed.set(old.id, node.id)
    return marked(node, 'modified')
  })
  const removed = [...pool.values()]
    .flat()
    .filter((node) => !replaced.has(node.id))
    .map((node) => marked({ ...node, selected: false }, 'removed'))
  if (removed.length > 0) changed = true

  const liveEdges = new Map<string, Edge>()
  for (const edge of live?.edges ?? []) {
    const source = renamed.get(edge.source) ?? edge.source
    const target = renamed.get(edge.target) ?? edge.target
    liveEdges.set(edgeKey({ ...edge, source, target }), edge)
  }
  const agentKeys = new Set(agent.edges.map(edgeKey))
  const edges = agent.edges.map((edge) => {
    if (liveEdges.has(edgeKey(edge))) return edge
    changed = true
    return strokeEdge(edge, 'added')
  })
  const present = new Set([...agentIds, ...removed.map((node) => node.id)])
  for (const [key, edge] of liveEdges) {
    if (agentKeys.has(key)) continue
    changed = true
    if (present.has(edge.source) && present.has(edge.target)) edges.push(strokeEdge(edge, 'removed'))
  }
  return { diagram: { ...agent, nodes: [...nodes, ...removed], edges }, changed }
}

interface VariableLike {
  name: string
  class?: string
  type: unknown
  location?: string
  initialValue?: string | null
}

const typeText = (type: unknown): string => {
  const data = record(type)
  const value = data?.value
  return typeof value === 'string' ? value : JSON.stringify(type)
}
const variableText = (variable: VariableLike): string =>
  `${variable.name} : ${typeText(variable.type)}${variable.initialValue ? ` := ${variable.initialValue}` : ''}${
    variable.location ? ` AT ${variable.location}` : ''
  }`
const variableKey = (variable: VariableLike): string =>
  JSON.stringify([variable.class ?? '', variable.type, variable.location ?? '', variable.initialValue ?? ''])

function variableMarks(live: readonly VariableLike[], agent: readonly VariableLike[]): VariableMark[] {
  const before = new Map(live.map((variable) => [variable.name.toLowerCase(), variable]))
  const after = new Set(agent.map((variable) => variable.name.toLowerCase()))
  const marks: VariableMark[] = []
  for (const variable of agent) {
    const old = before.get(variable.name.toLowerCase())
    if (!old) marks.push({ name: variable.name, mark: 'added', detail: variableText(variable) })
    else if (variableKey(old) !== variableKey(variable)) {
      marks.push({ name: variable.name, mark: 'modified', detail: variableText(variable) })
    }
  }
  for (const variable of live) {
    if (!after.has(variable.name.toLowerCase())) {
      marks.push({ name: variable.name, mark: 'removed', detail: variableText(variable) })
    }
  }
  return marks
}

const TAB_LANGUAGES = ['il', 'st', 'ld', 'sfc', 'fbd', 'python', 'cpp'] as const

/**
 * The review of one changed POU: a store that holds the agent's version of the project, with the POU's diagram merged
 * with what the agent removed and every changed element marked, for the editors to draw as they draw any POU.
 */
export function buildPouReview(
  live: OpenPLCStore,
  shadow: OpenPLCStore,
  change: { path: string; live: string | undefined; agent: string },
): PouReview | undefined {
  const pouName = pouOfPath(change.path)
  if (pouName === undefined) return undefined
  const shadowState = shadow.getState()
  const liveState = live.getState()
  const pou = shadowState.project.data.pous.find((candidate) => candidate.name === pouName)
  if (!pou) return undefined
  const livePou = liveState.project.data.pous.find((candidate) => candidate.name === pouName)
  const language = pou.body.language

  const store = createShadowStore(shadow)
  store.setState({ workspace: { ...store.getState().workspace, isReviewOnly: true, isDebuggerVisible: false } })
  let rungs = new Map<string, RungReview>()
  let diagramChanged = false
  if (language === 'ld') {
    const liveRungs = liveState.ladderFlows.find((flow) => flow.name === pouName)?.rungs ?? []
    const agentRungs = shadowState.ladderFlows.find((flow) => flow.name === pouName)?.rungs ?? []
    const merged = mergeRungs(liveRungs, agentRungs, change.live ?? '', change.agent)
    rungs = merged.marks
    diagramChanged = rungs.size > 0
    store.setState({
      ladderFlows: shadowState.ladderFlows.map((flow) =>
        flow.name === pouName ? { ...flow, rungs: merged.rungs } : flow,
      ),
    })
  } else if (language === 'fbd') {
    const liveRung = liveState.fbdFlows.find((flow) => flow.name === pouName)?.rung
    const agentFlow = shadowState.fbdFlows.find((flow) => flow.name === pouName)
    if (agentFlow) {
      const merged = mergeDiagram(liveRung, agentFlow.rung)
      diagramChanged = merged.changed
      store.setState({
        fbdFlows: shadowState.fbdFlows.map((flow) =>
          flow.name === pouName ? { ...flow, rung: merged.diagram } : flow,
        ),
      })
    }
  }

  const tabLanguage = TAB_LANGUAGES.find((candidate) => candidate === language)
  if (tabLanguage !== undefined) {
    const tab: TabsProps = {
      name: pouName,
      path: `/data/pous/${pou.pouType}/${pouName}`,
      elementType: { type: pou.pouType, language: tabLanguage },
    }
    const actions = store.getState().editorActions
    const model = actions.getEditorFromEditors(pouName) ?? CreateEditorObjectFromTab(tab)
    actions.addModel(model)
    actions.setEditor(model)
  }

  const liveBody = livePou?.body.value
  const agentBody = pou.body.value
  return {
    pouName,
    path: change.path,
    language,
    isNew: livePou === undefined,
    store,
    rungs,
    diagramChanged,
    ...(typeof agentBody === 'string'
      ? { body: { live: typeof liveBody === 'string' ? liveBody : '', agent: agentBody } }
      : {}),
    variables: variableMarks(livePou?.interface?.variables ?? [], pou.interface?.variables ?? []),
  }
}
