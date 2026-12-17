import type { Edge, Node } from '@xyflow/react'

import type { PLCPou } from '../../../middleware/shared/ports/types'
import type { OpenPLCStore } from '../../store'
import type { TabsProps } from '../../store/slices/tabs'
import { CreateEditorObjectFromTab } from '../../store/slices/tabs/utils'
import { generateIecVariablesToString } from '../../utils/generate-iec-variables-to-string'
import { parseGraphicalPouFromString } from '../../utils/PLC/pou-text-parser'
import { fbdFileText, fbdRungOf } from '../ai-shell/fbd-file'
import { ladderFileText, ladderRungsOf } from '../ai-shell/ladder-file'
import { createShadowStore } from '../ai-shell/shadow-store'
import { applyPouText } from '../save-actions'

export type DiffMark = 'added' | 'removed' | 'modified'

/** How a rung of the review diagram differs: `before` is the live version of a rung the agent changed. */
export type RungMark = DiffMark | 'before'

export interface RungDiff {
  /** The id of the rung in the project, which a `before` copy shares with its changed rung. */
  rungId: string
  mark: RungMark
}

/** One POU with its changes marked, in a store of its own that the POU's editors draw read-only. */
export interface PouDiff {
  pouName: string
  path: string
  language: string
  /** True when the POU exists only on the changed side. */
  isNew: boolean
  store: OpenPLCStore
  /** Ladder: the mark of each changed rung of the merged diagram, by the id it is drawn under. */
  rungs: ReadonlyMap<string, RungDiff>
  /** Ladder and FBD: true when the diagram differs. */
  diagramChanged: boolean
  /** Textual POUs: the body on each side. */
  body?: { live: string; agent: string }
  /** The variable declarations on each side, as text. */
  variablesText: { before: string; after: string }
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
): { rungs: R[]; marks: Map<string, RungDiff> } {
  const textOf = (content: string) =>
    new Map(ladderSections(content).rungs.map((rung) => [rung.id, rung.lines.join('\n')]))
  const liveBlocks = textOf(liveText)
  const agentBlocks = textOf(agentText)
  const liveById = new Map(live.map((rung) => [rung.id, rung]))
  const agentIds = new Set(agent.map((rung) => rung.id))
  const marks = new Map<string, RungDiff>()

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

const declarationsOf = (pou: PLCPou | undefined): string =>
  pou ? (pou.variablesText ?? generateIecVariablesToString(pou.interface?.variables ?? [])) : ''

const TAB_LANGUAGES = ['il', 'st', 'ld', 'sfc', 'fbd', 'python', 'cpp'] as const

/**
 * The diff of one POU between store `live` (before) and store `shadow` (after): a store that holds the changed side,
 * with the POU's diagram merged with what was removed and every changed element marked, for the editors to draw as
 * they draw any POU. `change` carries the file on each side in its text form, which decides the changed rungs.
 */
export function buildPouDiff(
  live: OpenPLCStore,
  shadow: OpenPLCStore,
  change: { path: string; live: string | undefined; agent: string },
): PouDiff | undefined {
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
  let rungs = new Map<string, RungDiff>()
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
    variablesText: { before: declarationsOf(livePou), after: declarationsOf(pou) },
  }
}

/* ───────────────────────────── two versions of a file ───────────────────────────── */

const POU_TYPE = /^\s*(?:\(\*.*?\*\)\s*)?(PROGRAM|FUNCTION_BLOCK|FUNCTION)\b/is
const POU_TYPES = { PROGRAM: 'program', FUNCTION_BLOCK: 'function-block', FUNCTION: 'function' } as const
const isPouKeyword = (value: string): value is keyof typeof POU_TYPES => value in POU_TYPES

interface GraphicalFile {
  pouName: string
  language: 'ld' | 'fbd'
  pouType: string
}

/** What a diagram file path and its content say the file is, or undefined when it is no Ladder or FBD POU file. */
function graphicalFile(path: string, ...contents: string[]): GraphicalFile | undefined {
  const pouName = pouOfPath(path)
  const extension = path.split('.').pop()?.toLowerCase()
  const language = extension === 'ld' || extension === 'fbd' ? extension : undefined
  if (pouName === undefined || language === undefined) return undefined
  for (const content of contents) {
    const keyword = POU_TYPE.exec(content)?.[1]?.toUpperCase() ?? ''
    if (isPouKeyword(keyword)) return { pouName, language, pouType: POU_TYPES[keyword] }
  }
  return undefined
}

/** The text form of a diagram file: its declarations as written, then its rungs or elements as text. */
function diagramText(store: OpenPLCStore, file: GraphicalFile, content: string): string {
  if (content.trim() === '') return ''
  return file.language === 'ld'
    ? ladderFileText(store, file.pouName, file.pouType, content)
    : fbdFileText(store, file.pouType, content)
}

/**
 * True when two versions of a Ladder or FBD POU file read differently: bytes that differ only in what the editor keeps
 * for itself, such as selection or viewport, are not a change. Any other file is compared as it is.
 */
export function pouFileChanged(store: OpenPLCStore, path: string, original: string, current: string): boolean {
  if (original === current) return false
  const file = graphicalFile(path, current, original)
  if (!file) return true
  return diagramText(store, file, original) !== diagramText(store, file, current)
}

/**
 * A copy of `base` in which POU `name` is `pou`, or is absent. With `content`, the file `pou` was read from, the POU is
 * loaded as the project loads a file, which also resolves the types of its variables against the project.
 */
function storeWithPou(base: OpenPLCStore, name: string, pou: PLCPou | undefined, content?: string): OpenPLCStore {
  const store = createShadowStore(base)
  const state = store.getState()
  const others = state.project.data.pous.filter((candidate) => candidate.name !== name)
  store.setState({
    project: { ...state.project, data: { ...state.project.data, pous: pou ? [...others, pou] : others } },
    ladderFlows: state.ladderFlows.filter((flow) => flow.name !== name),
    fbdFlows: state.fbdFlows.filter((flow) => flow.name !== name),
  })
  if (pou && content !== undefined && applyPouText(store, name, content).success) return store
  if (pou?.body.language === 'ld') {
    state.ladderFlowActions.addLadderFlow({ name, updated: false, rungs: ladderRungsOf(pou.body.value) })
  } else if (pou?.body.language === 'fbd') {
    state.fbdFlowActions.addFBDFlow({ name, updated: false, rung: fbdRungOf(pou.body.value) })
  }
  return store
}

/** `pou` with nothing in its diagram and no declarations: what is left of a deleted file. */
function emptied(pou: PLCPou): PLCPou {
  const cleared = { ...pou, variablesText: '', interface: { ...pou.interface, variables: [] } }
  if (pou.body.language === 'ld') return { ...cleared, body: { ...pou.body, value: { name: pou.name, rungs: [] } } }
  if (pou.body.language === 'fbd') {
    return { ...cleared, body: { ...pou.body, value: { name: pou.name, rung: fbdRungOf(undefined) } } }
  }
  return cleared
}

/**
 * The diff between two versions of a Ladder or FBD POU file as the project stores it, drawn against the project in
 * `base`. An empty `original` is an added file and an empty `current` a deleted one. Undefined when neither parses.
 */
export function buildPouFileDiff(
  base: OpenPLCStore,
  path: string,
  original: string,
  current: string,
): PouDiff | undefined {
  const file = graphicalFile(path, current, original)
  if (!file) return undefined
  const parse = (content: string): PLCPou | undefined => {
    if (content.trim() === '') return undefined
    try {
      return { ...parseGraphicalPouFromString(content, file.language, file.pouType), name: file.pouName }
    } catch {
      return undefined
    }
  }
  const before = parse(original)
  const parsed = parse(current)
  const after = parsed ?? (before ? emptied(before) : undefined)
  if (!after) return undefined
  const beforeStore = storeWithPou(base, file.pouName, before, original)
  const afterStore = storeWithPou(base, file.pouName, after, parsed ? current : undefined)
  return buildPouDiff(beforeStore, afterStore, {
    path,
    live: before ? diagramText(base, file, original) : undefined,
    agent: diagramText(base, file, current),
  })
}
