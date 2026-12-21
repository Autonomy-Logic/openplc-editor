import type { Edge, Node } from '@xyflow/react'

import type { FBDRungState, PLCVariable } from '../../../../../middleware/shared/ports/types'
import { ldSinkBuckets } from '../../../../../middleware/shared/utils/ladder-layout'
import {
  buildBlockNode,
  buildCommentNode,
  buildConnectionNode,
  buildVariableNode,
} from '../../../../components/_atoms/graphical-editor/fbd/buildNodes'
import type { BlockVariant } from '../../../../components/_atoms/graphical-editor/ladder/utils/types'
import {
  type FbdElement,
  type FbdSource,
  type FbdText,
  FbdTextError,
  type GridPoint,
  isFbdId,
  parseFbd,
  printFbd,
} from '../../../../utils/fbd-text/syntax'
import { newGraphicalEditorNodeID } from '../../../../utils/new-graphical-editor-node-id'
import {
  drawnBlockSignature,
  extensibleInputCount,
  withDrawnBlocks,
  withExtensibleInputCount,
} from '../../../../utils/PLC/xml-parser/language/ladder-xml'
import {
  alignBoxes,
  BOX_WIDTH,
  COMMENT_GAP,
  commentSize,
  FBD_GRID,
  fromGrid,
  INPUT_GAP,
  movedTo,
  newOverlap,
  type NodeMove,
  pinY,
  type Point,
  type Rect,
  rectDistance,
  rectOf,
  rectsOverlap,
  ROW_GAP,
  sizeOf,
  snap,
  snapDown,
  snapPoint,
  snapUp,
  toGrid,
  unitPoint,
  units,
  WIRE_GAP,
} from './fbd-layout'

export interface FbdTextContext {
  variables: readonly PLCVariable[]
  resolveBlock: (type: string) => BlockVariant | undefined
}

/** `typeChecks: false` skips the checks against declared types, for reading a diagram that already exists. */
export interface FbdBuildOptions {
  typeChecks?: boolean
  /** A live block keeps the pins it is drawn with, even when its type now declares others. */
  asDrawn?: boolean
}

/** `notes` tells what the layout could not do as asked, one sentence each. */
export type FbdBuildResult = { ok: true; rung: FBDRungState; notes: string[] } | { ok: false; error: FbdTextError }

type Data = Record<string, unknown>

const record = (value: unknown): Data | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined
const text = (data: Data | undefined, key: string): string => {
  const value = data?.[key]
  return typeof value === 'string' ? value : ''
}
const count = (data: Data | undefined, key: string): number => {
  const value = data?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}
const variableName = (node: Node): string => text(record(node.data.variable), 'name')
const handleIds = (node: Node, key: 'inputHandles' | 'outputHandles'): string[] => {
  const handles = node.data[key]
  if (!Array.isArray(handles)) return []
  return handles.map((handle) => text(record(handle), 'id')).filter((id) => id !== '')
}
const findVariable = (variables: readonly PLCVariable[], name: string): PLCVariable | undefined =>
  variables.find((variable) => variable.name.toLowerCase() === name.toLowerCase())

type Kind = FbdElement['kind']
const KIND_OF_TYPE: Record<string, Kind | undefined> = {
  block: 'block',
  'input-variable': 'in',
  'output-variable': 'out',
  'inout-variable': 'inout',
  connector: 'connector',
  continuation: 'continuation',
  comment: 'comment',
}
const PREFIX: Record<Kind, string> = {
  block: 'b',
  in: 'i',
  out: 'o',
  inout: 'io',
  connector: 'k',
  continuation: 'n',
  comment: 'c',
}
const kindOf = (node: Node): Kind | undefined => KIND_OF_TYPE[node.type ?? '']
const hasOutput = (kind: Kind): boolean =>
  kind === 'block' || kind === 'in' || kind === 'inout' || kind === 'continuation'

class Inexpressible extends Error {}

/* ───────────────────────────── ids ───────────────────────────── */

const byPosition = (a: Node, b: Node): number => a.position.y - b.position.y || a.position.x - b.position.x

/** The elements other than comments: the ones that are no sink by position, then the sinks in the order they run. */
function inEmissionOrder(nodes: readonly Node[]): Node[] {
  const { ordered, others } = ldSinkBuckets([{ nodes }])
  const sinks = [...ordered, ...others]
  const placed = new Set(sinks.map((node) => node.id))
  const leading = nodes.filter((node) => !placed.has(node.id) && node.type !== 'comment').sort(byPosition)
  return [...leading, ...sinks]
}

/**
 * The line each comment prints before: of the lines whose element has its top at or below the top of the comment,
 * the one with the nearest element, the earlier line when two are as near. A comment with no such line prints last.
 */
function headedLines(comments: readonly Node[], lines: readonly Node[]): Map<Node | undefined, Node[]> {
  const headed = new Map<Node | undefined, Node[]>()
  const rects = lines.map(rectOf)
  for (const comment of [...comments].sort(byPosition)) {
    const rect = rectOf(comment)
    let nearest: Node | undefined
    let least = Infinity
    lines.forEach((line, index) => {
      if (rects[index].top < rect.top) return
      const distance = rectDistance(rect, rects[index])
      if (distance < least) {
        least = distance
        nearest = line
      }
    })
    headed.set(nearest, [...(headed.get(nearest) ?? []), comment])
  }
  return headed
}

const HASH_LENGTH = 5

/** A 64-bit FNV-1a style hash of `text` in base 36: the same text always gives the same letters and digits. */
function hashOf(text: string): string {
  let low = 0x811c9dc5
  let high = 0x01000193
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    low = Math.imul(low ^ code, 0x01000193) >>> 0
    high = Math.imul(high ^ code ^ (low >>> 15), 0x85ebca6b) >>> 0
  }
  // Lowest digit first: the top base-36 digit of a 32-bit number is only ever 0 or 1.
  const digits = (value: number): string => [...value.toString(36).padStart(7, '0')].reverse().join('')
  return `${digits(low)}${digits(high)}`
}

/**
 * The text id of each node: its own id when it is a short identifier, otherwise a kind prefix and a hash of its own
 * id. An id depends only on its node, so it stays the same when other elements are added or removed; two that would
 * be equal, or equal to a node's own short id, take more of the hash.
 */
export function fbdTextIds(nodes: readonly Node[]): Map<string, string> {
  const own = new Map<string, number>()
  for (const node of nodes)
    if (isFbdId(node.id)) own.set(node.id.toLowerCase(), (own.get(node.id.toLowerCase()) ?? 0) + 1)
  const ids = new Map<string, string>()
  const hashed = new Map<string, { prefix: string; hash: string }>()
  for (const node of nodes) {
    if (isFbdId(node.id) && own.get(node.id.toLowerCase()) === 1) ids.set(node.id, node.id)
    else hashed.set(node.id, { prefix: PREFIX[kindOf(node) ?? 'block'], hash: hashOf(node.id) })
  }
  const given = new Set<string>()
  let open = [...hashed.keys()]
  for (let length = HASH_LENGTH; open.length > 0; length++) {
    const candidates = new Map<string, string[]>()
    for (const nodeId of open) {
      const entry = hashed.get(nodeId)
      if (!entry) continue
      // Past the end of the hash the node id itself tells two apart: only ids that differ reach here.
      const tail = length > entry.hash.length ? `_${length - entry.hash.length}_${open.indexOf(nodeId)}` : ''
      const candidate = `${entry.prefix}${entry.hash.slice(0, length)}${tail}`
      candidates.set(candidate, [...(candidates.get(candidate) ?? []), nodeId])
    }
    open = []
    for (const [candidate, nodeIds] of candidates) {
      if (nodeIds.length === 1 && !own.has(candidate) && !given.has(candidate)) {
        ids.set(nodeIds[0], candidate)
        given.add(candidate)
      } else {
        open.push(...nodeIds)
      }
    }
  }
  return ids
}

/* ───────────────────────────── diagram → text ───────────────────────────── */

function readDiagram(rung: FBDRungState): FbdText {
  const byId = new Map(rung.nodes.map((node) => [node.id, node]))
  for (const node of rung.nodes) {
    if (kindOf(node) === undefined) throw new Inexpressible(`element type ${node.type ?? '(none)'} is not supported`)
  }
  const ids = fbdTextIds(rung.nodes)
  const incoming = new Map<string, Edge[]>()
  const outgoing = new Set<string>()
  for (const edge of rung.edges) {
    const source = byId.get(edge.source)
    const target = byId.get(edge.target)
    if (!source || !target) throw new Inexpressible('a wire ends on an element that does not exist')
    const sourceKind = kindOf(source)
    if (sourceKind === undefined || !hasOutput(sourceKind))
      throw new Inexpressible('a wire starts on an element with no output')
    // A box or a connector has one input: its wires are one list whatever handle each names.
    const key = kindOf(target) === 'block' ? `${edge.target}\u0000${edge.targetHandle ?? ''}` : edge.target
    if (sourceKind === 'block' && !handleIds(source, 'outputHandles').includes(edge.sourceHandle ?? '')) {
      throw new Inexpressible(`a wire starts on a pin ${ids.get(source.id) ?? source.id} does not have`)
    }
    if (kindOf(target) === 'block' && !handleIds(target, 'inputHandles').includes(edge.targetHandle ?? '')) {
      throw new Inexpressible(`a wire ends on a pin ${ids.get(target.id) ?? target.id} does not have`)
    }
    incoming.set(key, [...(incoming.get(key) ?? []), edge])
    outgoing.add(edge.source)
  }

  /**
   * One source per wire into `handle` of a block, or into a box or connector, in the order the diagram holds them. An
   * input box prints its position wherever it is named: the same name and position on several lines is one box.
   */
  const sourcesOf = (node: Node, handle: string | undefined): FbdSource[] => {
    const edges = incoming.get(handle !== undefined ? `${node.id}\u0000${handle}` : node.id) ?? []
    const at = { line: 0, column: 0 }
    return edges.flatMap((edge): FbdSource[] => {
      const source = byId.get(edge.source)
      if (!source) return []
      if (kindOf(source) === 'in' && variableName(source) !== '') {
        return [{ kind: 'expr', text: variableName(source), at, place: toGrid(source.position) }]
      }
      const id = ids.get(source.id) ?? source.id
      return [
        kindOf(source) === 'block'
          ? { kind: 'element', id, pin: edge.sourceHandle ?? '', at }
          : { kind: 'element', id, at },
      ]
    })
  }

  const elements: FbdElement[] = []
  const at = { line: 0, column: 0 }
  const printsLine = (node: Node): boolean =>
    kindOf(node) !== 'in' || !outgoing.has(node.id) || variableName(node) === ''
  const lines = inEmissionOrder(rung.nodes).filter(printsLine)
  const headed = headedLines(
    rung.nodes.filter((node) => node.type === 'comment'),
    lines,
  )
  const comment = (node: Node): FbdElement => ({
    kind: 'comment',
    id: ids.get(node.id) ?? node.id,
    text: text(node.data, 'content'),
    at,
    place: toGrid(node.position),
  })
  for (const node of lines) {
    elements.push(...(headed.get(node) ?? []).map(comment))
    const id = ids.get(node.id) ?? node.id
    const order = count(node.data, 'executionOrder')
    const place = toGrid(node.position)
    switch (kindOf(node)) {
      case 'block': {
        const variant = record(node.data.variant)
        const type = text(variant, 'name')
        if (type === '') throw new Inexpressible(`block ${id} has no type`)
        const instance = text(variant, 'type') === 'function-block' ? variableName(node) : undefined
        const pins = handleIds(node, 'inputHandles').flatMap((pin) => {
          const sources = sourcesOf(node, pin)
          return sources.length > 0 ? [{ pin, sources, at }] : []
        })
        elements.push({
          kind: 'block',
          id,
          type,
          instance,
          executionControl: node.data.executionControl === true,
          pins,
          order,
          at,
          place,
        })
        break
      }
      case 'in':
        elements.push({ kind: 'in', id, expr: variableName(node), order, at, place })
        break
      case 'out':
      case 'inout': {
        const kind = kindOf(node) === 'out' ? 'out' : 'inout'
        elements.push({
          kind,
          id,
          expr: variableName(node),
          sources: sourcesOf(node, undefined),
          order,
          at,
          place,
        })
        break
      }
      case 'connector':
        elements.push({
          kind: 'connector',
          id,
          name: variableName(node),
          sources: sourcesOf(node, undefined),
          at,
          place,
        })
        break
      case 'continuation':
        elements.push({ kind: 'continuation', id, name: variableName(node), at, place })
        break
      default:
        break
    }
  }
  elements.push(...(headed.get(undefined) ?? []).map(comment))
  return { kind: 'diagram', elements }
}

/** Why the parser would not read the printed diagram back as the same text, or undefined when it does. */
function parseProblem(printed: string): string | undefined {
  try {
    return printFbd(parseFbd(printed)) === printed ? undefined : 'the text does not parse back the same'
  } catch (error) {
    if (error instanceof FbdTextError) return `the text would not parse back: ${error.message}`
    throw error
  }
}

/**
 * The FBD body as text. A diagram the text cannot express, whose text the parser would not read back, or one that does
 * not read back to the same text, comes back read-only with `stEquivalent()` as its body.
 */
export function fbdToText(rung: FBDRungState, context: FbdTextContext, stEquivalent: () => string): FbdText {
  try {
    const diagram = readDiagram(rung)
    const printed = printFbd(diagram)
    const problem = parseProblem(printed)
    if (problem !== undefined) throw new Inexpressible(problem)
    let failure = ''
    for (const asDrawn of [false, true]) {
      const rebuilt = buildFbdFromText(diagram, context, rung, { typeChecks: false, asDrawn })
      if (!rebuilt.ok) failure = failure || rebuilt.error.reason
      else if (printFbd(readDiagram(rebuilt.rung)) === printed) return diagram
      else failure = failure || 'the diagram does not read back the same'
    }
    throw new Inexpressible(failure)
  } catch (error) {
    if (error instanceof Inexpressible) return { kind: 'readonly', reason: error.message, st: stEquivalent() }
    throw error
  }
}

/* ───────────────────────────── text → diagram ───────────────────────────── */

/** The compiler runs unordered elements by Y first unless they are within this many units, then by X. */
const POSITION_BAND = 10
const INPUT_WIDTH = BOX_WIDTH
/** How many columns to the left an input box looks for a free place beside a pin. */
const INPUT_TRIES = 100
/** How many units up and to the left of its place a comment looks for a free one above a positioned element. */
const COMMENT_REACH = { up: 12, left: 24 }
/** How many times an element moves down to make room for the comments above it. */
const HEADING_TRIES = 50
/** How many times the boxes of a new diagram are aligned again after comments moved with them. */
const ALIGN_ROUNDS = 8

interface Built {
  element: FbdElement
  node: Node
  kept: boolean
  /** Whether the text gives the element's position; the layout places the others. */
  fixed: boolean
}

/** An input box drawn for a variable or literal source. */
interface InputBox {
  source: Extract<FbdSource, { kind: 'expr' }>
  node: Node
  fixed: boolean
  /** The element and pin the box is placed beside, and its column there. */
  target: Built
  handle: string
  column: number
}

function withoutUiState(node: Node): Node {
  const { selected: _selected, dragging: _dragging, ...rest } = node
  return { ...rest, selected: false }
}

const samePlace = (a: GridPoint, b: GridPoint): boolean => a.x === b.x && a.y === b.y

class FbdBuilder {
  private readonly liveById = new Map<string, Node>()
  /** The ids of the live input boxes that print inside the line of the pin they feed: no text id names them. */
  private readonly inlineBoxes = new Set<string>()
  private readonly liveNodes: readonly Node[]
  private readonly liveEdges: Edge[]
  private readonly elements = new Map<string, FbdElement>()
  private numeric: number
  private readonly blockSignatures = new Map<string, BlockVariant>()
  /** The width of one column of input boxes beside each newly placed node, by node id. */
  private readonly columnWidths = new Map<string, number>()
  /** The comments the layout stacked above the row of a statement element, by the node id of that element. */
  private readonly headed = new Map<string, string[]>()

  private readonly resolveBlock: FbdTextContext['resolveBlock']
  /** What the layout could not do as asked. */
  readonly notes: string[] = []

  constructor(
    private readonly context: FbdTextContext,
    live: FBDRungState | undefined,
    private readonly typeChecks: boolean,
    private readonly asDrawn: boolean,
  ) {
    // A type the project no longer defines keeps the pins of a live block of that type.
    this.resolveBlock = withDrawnBlocks(context.resolveBlock, live?.nodes ?? [])
    this.liveNodes = live?.nodes ?? []
    this.liveEdges = live?.edges ?? []
    if (live) {
      const ids = fbdTextIds(live.nodes)
      for (const node of live.nodes) this.liveById.set((ids.get(node.id) ?? node.id).toLowerCase(), node)
      const feeding = new Set(live.edges.map((edge) => edge.source))
      for (const node of live.nodes) {
        if (kindOf(node) === 'in' && variableName(node) !== '' && feeding.has(node.id)) this.inlineBoxes.add(node.id)
      }
    }
    this.numeric = 1_000_000_000 + Math.floor(Math.random() * 900_000) * 1_000
  }

  private nextNumericId(): string {
    this.numeric += 1
    return String(this.numeric)
  }

  build(text: Extract<FbdText, { kind: 'diagram' }>, comment: string): FBDRungState {
    for (const element of text.elements) this.elements.set(element.id.toLowerCase(), element)
    for (const element of text.elements) this.check(element)

    const built: Built[] = text.elements.map((element) => this.node(element))
    const { boxes, edges } = this.wire(built)
    const laidOut = this.layout(built, boxes)
    this.checkIds(
      laidOut,
      [...boxes, ...laidOut].map((each) => each.node),
    )
    const { placed, inputs } = this.aligned(laidOut, this.placeBoxes(laidOut, boxes), edges)
    this.checkOverlaps(placed, inputs)
    const nodes = [...inputs.map((box) => box.node), ...placed.map((entry) => entry.node)]
    this.noteOrder(nodes)
    return { comment, nodes, edges, selectedNodes: [] }
  }

  /**
   * A diagram laid out whole with its boxes where `alignBoxes` puts them, so that aligning it moves nothing. The
   * comments above a box that moves up or down go with it; a box whose comments find no place there stays.
   */
  private aligned(
    placed: readonly Built[],
    inputs: readonly InputBox[],
    edges: readonly Edge[],
  ): { placed: Built[]; inputs: InputBox[] } {
    const start = [...inputs, ...placed].map((each) => each.node)
    if ([...placed, ...inputs].some((each) => each.fixed)) return { placed: [...placed], inputs: [...inputs] }
    const kept = new Set<string>()
    let nodes: readonly Node[] = start
    for (let attempt = 0; attempt < ALIGN_ROUNDS; attempt++) {
      const settled = this.alignedWithout(start, edges, kept)
      nodes = settled.nodes
      if (settled.stuck === undefined) break
      kept.add(settled.stuck)
    }
    const moved = new Map(nodes.map((node) => [node.id, node]))
    return {
      placed: placed.map((entry) => ({ ...entry, node: moved.get(entry.node.id) ?? entry.node })),
      inputs: inputs.map((box) => ({ ...box, node: moved.get(box.node.id) ?? box.node })),
    }
  }

  /** `start` with every box but `kept` aligned until nothing moves; `stuck` is a box its comments cannot follow. */
  private alignedWithout(
    start: readonly Node[],
    edges: readonly Edge[],
    kept: ReadonlySet<string>,
  ): { nodes: readonly Node[]; stuck?: string } {
    const chosen = kept.size > 0 ? new Set(start.map((node) => node.id).filter((id) => !kept.has(id))) : undefined
    let nodes: readonly Node[] = start
    for (let round = 0; round < ALIGN_ROUNDS; round++) {
      const result = alignBoxes({ nodes, edges }, chosen, true)
      if (result.moves.length === 0) break
      const followed = this.withComments(result.nodes, result.moves)
      if (followed.stuck !== undefined) return followed
      nodes = followed.nodes
    }
    return { nodes }
  }

  /**
   * The comments above each box of `moves` that changed row, stacked right above it again; `stuck` is a box whose
   * comments have no free place there.
   */
  private withComments(nodes: readonly Node[], moves: readonly NodeMove[]): { nodes: Node[]; stuck?: string } {
    const next = [...nodes]
    const index = new Map(next.map((node, at) => [node.id, at]))
    for (const move of moves) {
      const comments = this.headed.get(move.id) ?? []
      const box = next[index.get(move.id) ?? -1]
      if (comments.length === 0 || move.from.y === move.to.y || !box) continue
      const obstacles = next.filter((node) => !comments.includes(node.id)).map(rectOf)
      let head = rectOf(box)
      for (const id of [...comments].reverse()) {
        const at = index.get(id)
        if (at === undefined) continue
        const above = { x: snapDown(head.left), y: snapDown(head.top - COMMENT_GAP - sizeOf(next[at]).height) }
        const free = this.freeAbove(next[at], head, obstacles)
        if (!free || free.x !== above.x || free.y !== above.y) return { nodes: next, stuck: move.id }
        next[at] = movedTo(next[at], free)
        head = rectOf(next[at])
        obstacles.push(head)
      }
    }
    return { nodes: next }
  }

  /** Refuses a diagram in which two nodes have the same id. */
  private checkIds(placed: readonly Built[], nodes: readonly Node[]): void {
    const seen = new Set<string>()
    for (const node of nodes) {
      if (seen.has(node.id)) {
        const sharing = placed.filter((each) => each.node.id === node.id)
        const entry = sharing.find((each) => !each.kept) ?? sharing[0]
        throw new FbdTextError(
          entry?.element.at ?? { line: 1, column: 1 },
          `two elements of the diagram would have the id ${node.id}: give ${entry ? `@${entry.element.id}` : 'one of them'} another id`,
        )
      }
      seen.add(node.id)
    }
  }

  /** Notes that the elements with no ORDER the live diagram already had now run in another order. */
  private noteOrder(nodes: readonly Node[]): void {
    if (this.liveNodes.length === 0) return
    const after = ldSinkBuckets([{ nodes }])
    const liveIds = ldSinkBuckets([{ nodes: this.liveNodes }]).others.map((node) => node.id)
    const builtIds = after.others.map((node) => node.id)
    const inLive = new Set(liveIds)
    const inBuilt = new Set(builtIds)
    const was = liveIds.filter((id) => inBuilt.has(id))
    const is = builtIds.filter((id) => inLive.has(id))
    if (was.join('\u0000') === is.join('\u0000')) return
    const ids = fbdTextIds(nodes)
    const order = [...after.ordered, ...after.others].map((node) => `@${ids.get(node.id) ?? node.id}`)
    this.notes.push(
      `elements with no ORDER run by position, and they now run in another order: ${order.join(', ')} (check with openplc pou st <pou>)`,
    )
  }

  private signature(element: Extract<FbdElement, { kind: 'block' }>): BlockVariant {
    const cached = this.blockSignatures.get(element.id)
    if (cached) return cached
    const live = this.liveById.get(element.id.toLowerCase())
    const drawn = this.asDrawn && live?.type === 'block' ? drawnBlockSignature(live.data) : undefined
    const found = drawn?.name.toUpperCase() === element.type.toUpperCase() ? drawn : this.resolveBlock(element.type)
    if (!found)
      throw new FbdTextError(element.at, `block type ${element.type} is not defined in the project or its libraries`)
    const extensible = extensibleInputCount(element.pins.map((pin) => pin.pin))
    const signature = withExtensibleInputCount(found, extensible)
    this.blockSignatures.set(element.id, signature)
    return signature
  }

  private outputsOf(element: FbdElement): string[] {
    if (element.kind !== 'block') return []
    const signature = this.signature(element)
    const outputs = signature.variables
      .filter((variable) => variable.class === 'output' || variable.class === 'inOut')
      .map((variable) => variable.name)
    return element.executionControl ? ['ENO', ...outputs] : outputs
  }

  private inputsOf(element: Extract<FbdElement, { kind: 'block' }>): string[] {
    const inputs = this.signature(element)
      .variables.filter((variable) => variable.class === 'input' || variable.class === 'inOut')
      .map((variable) => variable.name)
    return element.executionControl ? ['EN', ...inputs] : inputs
  }

  private checkSource(source: FbdSource | undefined): void {
    if (!source || source.kind === 'expr') return
    const target = this.elements.get(source.id.toLowerCase())
    if (!target) throw new FbdTextError(source.at, `no element @${source.id}`)
    if (!hasOutput(target.kind))
      throw new FbdTextError(
        source.at,
        `@${target.id} is ${target.kind === 'comment' ? 'a comment' : `an ${target.kind.toUpperCase()}`} and has no output`,
      )
    if (target.kind === 'block') {
      if (source.pin === undefined)
        throw new FbdTextError(source.at, `name the output of @${target.id}: @${target.id}.PIN`)
      const outputs = this.outputsOf(target)
      if (!outputs.some((pin) => pin.toUpperCase() === source.pin?.toUpperCase())) {
        throw new FbdTextError(
          source.at,
          `${target.type} has no output pin ${source.pin} (outputs: ${outputs.join(', ')})`,
        )
      }
    } else if (source.pin !== undefined) {
      throw new FbdTextError(source.at, `@${target.id} has one output: write @${target.id} without a pin`)
    }
  }

  private check(element: FbdElement): void {
    switch (element.kind) {
      case 'block': {
        const signature = this.signature(element)
        if (signature.type === 'function-block' && element.instance === undefined) {
          throw new FbdTextError(
            element.at,
            `${signature.name} is a function block: write Instance:${signature.name}(...)`,
          )
        }
        if (signature.type !== 'function-block' && element.instance !== undefined) {
          throw new FbdTextError(element.at, `${signature.name} is a function and takes no instance`)
        }
        const declared =
          element.instance === undefined ? undefined : findVariable(this.context.variables, element.instance)?.type
        if (
          this.typeChecks &&
          declared !== undefined &&
          (declared.definition === 'array' || declared.value.toUpperCase() !== signature.name.toUpperCase())
        ) {
          throw new FbdTextError(
            element.at,
            `${element.instance ?? ''} is declared as ${declared.value}, not ${signature.name}: use an instance of ${signature.name}`,
          )
        }
        const inputs = this.inputsOf(element)
        for (const pin of element.pins) {
          if (!inputs.some((input) => input.toUpperCase() === pin.pin.toUpperCase())) {
            throw new FbdTextError(
              pin.at,
              `${signature.name} has no input pin ${pin.pin} (inputs: ${inputs.join(', ')})`,
            )
          }
          for (const source of pin.sources) this.checkSource(source)
        }
        return
      }
      case 'out':
      case 'inout':
      case 'connector':
        for (const source of element.sources) this.checkSource(source)
        return
      default:
        return
    }
  }

  private reference(name: string): PLCVariable | { id: string; name: string } {
    return findVariable(this.context.variables, name) ?? { id: '', name }
  }

  private keepVariable(live: Node, name: string): unknown {
    return variableName(live) === name ? live.data.variable : this.reference(name)
  }

  /** The element's node: the live one with its fields updated when it is the same kind, otherwise a new one. */
  private node(element: FbdElement): Built {
    const named = this.liveById.get(element.id.toLowerCase())
    const live = named !== undefined && !this.inlineBoxes.has(named.id) ? named : undefined
    const same = live !== undefined && kindOf(live) === element.kind ? live : undefined
    const id = same?.id ?? live?.id ?? (isFbdId(element.id) ? element.id : newGraphicalEditorNodeID('FBD'))
    const position = element.place ? fromGrid(element.place) : { x: 0, y: 0 }
    const numericId = same ? text(same.data, 'numericId') || this.nextNumericId() : this.nextNumericId()
    const finish = (node: Node): Built => ({
      element,
      node: withoutUiState(movedTo({ ...node, data: { ...node.data, numericId } }, position)),
      kept: same !== undefined,
      fixed: element.place !== undefined,
    })
    switch (element.kind) {
      case 'block': {
        const signature = this.signature(element)
        const pinsFit =
          same !== undefined &&
          text(record(same.data.variant), 'name').toUpperCase() === signature.name.toUpperCase() &&
          same.data.executionControl === element.executionControl &&
          this.inputsOf(element).every((pin) => handleIds(same, 'inputHandles').includes(pin)) &&
          handleIds(same, 'inputHandles').length === this.inputsOf(element).length
        const base =
          pinsFit && same
            ? same
            : buildBlockNode({ id, position, variant: signature, executionControl: element.executionControl })
        const variable =
          element.instance !== undefined
            ? same
              ? this.keepVariable(same, element.instance)
              : this.reference(element.instance)
            : base.data.variable
        return finish({ ...base, data: { ...base.data, variable, executionOrder: element.order } })
      }
      case 'in':
      case 'out':
      case 'inout': {
        const variant =
          element.kind === 'in' ? 'input-variable' : element.kind === 'out' ? 'output-variable' : 'inout-variable'
        const base = same ?? buildVariableNode({ id, position, variant })
        const variable = same ? this.keepVariable(same, element.expr) : this.reference(element.expr)
        return finish({ ...base, data: { ...base.data, variable, executionOrder: element.order } })
      }
      case 'connector':
      case 'continuation': {
        const base = same ?? buildConnectionNode({ id, position, variant: element.kind, label: element.name })
        const variable = { ...record(base.data.variable), id: 'connection', name: element.name }
        return finish({ ...base, data: { ...base.data, variable } })
      }
      case 'comment': {
        if (same) return finish({ ...same, data: { ...same.data, content: element.text } })
        const base = buildCommentNode({ id, position })
        const size = commentSize(element.text, base.width ?? 0)
        return finish({ ...base, ...size, measured: size, data: { ...base.data, content: element.text } })
      }
    }
  }

  /**
   * The sources of an element with the input handle each one feeds, and its column: how many sources drawn as a box
   * beside the element come before it on the same pin.
   */
  private feeds(entry: Built): { source: FbdSource; handle: string; column: number }[] {
    const { element, node } = entry
    const beside = (source: FbdSource): boolean => {
      const kind = source.kind === 'expr' ? 'in' : this.elements.get(source.id.toLowerCase())?.kind
      return kind === 'in' || kind === 'continuation'
    }
    const onPin = (sources: readonly FbdSource[], handle: string) => {
      let column = 0
      return sources.map((source) => ({ source, handle, column: beside(source) ? column++ : column }))
    }
    if (element.kind === 'block') {
      const handles = handleIds(node, 'inputHandles')
      return element.pins.flatMap((pin) =>
        onPin(pin.sources, handles.find((id) => id.toUpperCase() === pin.pin.toUpperCase()) ?? pin.pin),
      )
    }
    if (element.kind === 'out' || element.kind === 'inout' || element.kind === 'connector') {
      return onPin(element.sources, handleIds(node, 'inputHandles')[0] ?? 'input-variable')
    }
    return []
  }

  /**
   * Lays out the elements with no position below the ones that have one, as a ladder reads: a statement element goes
   * to the right of what feeds it, on the line of the pin it reads, and a chain with no source starts a new row
   * below. Unordered statement elements keep the position order of the text, since that is the order they run in.
   * A comment heads the lines after it, up to the next comment: it goes above the top-left of the row of its next
   * line, which moves down to make room, or above that element when it has a position. A comment with no line after
   * it goes below everything. Every position is on the grid. Depends only on the text order, on ORDER values and on
   * the wiring.
   */
  private layout(built: Built[], boxes: readonly InputBox[]): Built[] {
    const fresh = built.filter((entry) => !entry.fixed)
    if (fresh.length === 0) return built
    const keyOf = (entry: Built): string => entry.element.id.toLowerCase()
    const probes = new Map(fresh.map((entry) => [keyOf(entry), movedTo(entry.node, { x: 0, y: 0 })]))
    const entries = new Map(fresh.map((entry) => [keyOf(entry), entry]))
    const probe = (key: string): Node => probes.get(key) ?? { id: key, position: { x: 0, y: 0 }, data: {} }
    const width = (key: string): number => sizeOf(probe(key)).width
    const height = (key: string): number => sizeOf(probe(key)).height
    const isStatement = (key: string): boolean => {
      const kind = entries.get(key)?.element.kind
      return kind === 'block' || kind === 'out' || kind === 'inout' || kind === 'connector'
    }
    const isOrdered = (key: string): boolean => {
      const element = entries.get(key)?.element
      return element !== undefined && 'order' in element && (element.order ?? 0) > 0
    }

    interface Link {
      from: string
      fromHandle: string
      toHandle: string
      column: number
    }
    const linksTo = new Map<string, Link[]>()
    /** How many columns of input boxes the text sources of an element need beside it. */
    const textColumns = new Map<string, number>()
    for (const entry of fresh) {
      const key = keyOf(entry)
      const links: Link[] = []
      for (const { source, handle, column } of this.feeds({ ...entry, node: probe(key) })) {
        if (source.kind === 'expr') {
          textColumns.set(key, Math.max(textColumns.get(key) ?? 0, column + 1))
          continue
        }
        const from = source.id.toLowerCase()
        const origin = probes.get(from)
        if (!origin) continue
        const outputs = handleIds(origin, 'outputHandles')
        const fromHandle = outputs.find((pin) => pin.toUpperCase() === source.pin?.toUpperCase()) ?? outputs[0] ?? ''
        links.push({ from, fromHandle, toHandle: handle, column })
      }
      linksTo.set(key, links)
    }

    interface Box {
      left: number
      right: number
      top: number
      bottom: number
      /** A box on its own: two of them on neighbouring pins of one block stay level with their pins. */
      slim: boolean
    }
    const isSlim = (key: string): boolean => {
      const kind = entries.get(key)?.element.kind
      return kind === 'out' || kind === 'inout' || kind === 'connector'
    }
    const fixed = [
      ...built.filter((entry) => entry.fixed).map((entry) => entry.node),
      ...boxes.filter((box) => box.fixed).map((box) => box.node),
    ]
    const start = fixed.reduce((max, node) => Math.max(max, rectOf(node).bottom), 0)
    const origin = fixed.length > 0 ? snapUp(start + ROW_GAP * 2) : 0
    const taken: Box[] = []
    const position = new Map<string, Point>()
    const unordered: Point[] = []
    const floor = (): number => taken.reduce((max, box) => Math.max(max, box.bottom), origin - ROW_GAP * 2)
    const clear = (box: Omit<Box, 'bottom'>, size: number): number => {
      let top = snapUp(box.top)
      for (let moved = true; moved; ) {
        moved = false
        for (const other of taken) {
          const beside = box.left < other.right && box.right > other.left
          const gap = box.slim && other.slim ? FBD_GRID : ROW_GAP
          if (beside && top < other.bottom + gap && top + size + gap > other.top) {
            top = snapUp(other.bottom + gap)
            moved = true
          }
        }
      }
      return top
    }
    const runsAfter = (earlier: Point, x: number, y: number): boolean => {
      const gap = Math.trunc(y) - Math.trunc(earlier.y)
      return Math.abs(gap) >= POSITION_BAND ? gap > 0 : Math.trunc(x) > Math.trunc(earlier.x)
    }

    const order = fresh.map(keyOf)
    const ordered = order.filter((key) => isStatement(key) && isOrdered(key))
    const orderOf = (key: string): number => {
      const element = entries.get(key)?.element
      return element !== undefined && 'order' in element ? (element.order ?? 0) : 0
    }
    const placing = [
      ...order.filter((key) => isStatement(key) && !isOrdered(key)),
      ...ordered.sort((a, b) => orderOf(a) - orderOf(b)),
    ]

    /** The element of the line after each comment with no position, by the key of the comment. */
    const headOf = new Map<string, Built>()
    /** The comments that go above the row of an element with no position, by the key of that element. */
    const headings = new Map<string, string[]>()
    let waiting: string[] = []
    for (const entry of built) {
      if (entry.element.kind === 'comment') {
        if (!entry.fixed) waiting.push(keyOf(entry))
        continue
      }
      for (const comment of waiting) headOf.set(comment, entry)
      const key = keyOf(entry)
      // A box or a continuation is drawn in the row of the first element placed that reads it.
      const reader = isStatement(key)
        ? key
        : placing.find((each) => linksTo.get(each)?.some((link) => link.from === key))
      if (!entry.fixed && waiting.length > 0) {
        headings.set(reader ?? key, [...(headings.get(reader ?? key) ?? []), ...waiting])
      }
      waiting = []
    }
    const roomFor = (comments: readonly string[]): number =>
      comments.reduce((sum, comment) => sum + height(comment) + COMMENT_GAP, 0)
    /** Stacks `comments` down from `top` with their left edge at `left`, the last one a gap above what they head. */
    const stack = (comments: readonly string[], left: number, top: number): void => {
      let y = top
      for (const comment of comments) {
        position.set(comment, { x: left, y })
        taken.push({ left, right: left + width(comment), top: y, bottom: y + height(comment), slim: false })
        y += height(comment) + COMMENT_GAP
      }
    }

    const placeStatement = (key: string, seen: ReadonlySet<string> = new Set()): void => {
      if (position.has(key) || seen.has(key)) return
      const links = linksTo.get(key) ?? []
      for (const link of links) {
        if (isStatement(link.from) && isOrdered(link.from)) placeStatement(link.from, new Set([...seen, key]))
      }
      const sources = links.filter((link) => isStatement(link.from) && position.has(link.from))
      const lazy = links.filter((link) => !isStatement(link.from) && !position.has(link.from))
      const columnWidth = snapUp(Math.max(INPUT_WIDTH, ...lazy.map((link) => width(link.from))) + INPUT_GAP)
      const columns = Math.max(
        textColumns.get(key) ?? 0,
        sources.length === 0 ? 1 : 0,
        ...lazy.map((link) => link.column + 1),
      )
      const lane = columns * columnWidth
      const placedNode = entries.get(key)?.node
      if (placedNode) this.columnWidths.set(placedNode.id, columnWidth)
      const right = sources.reduce(
        (max, link) => Math.max(max, (position.get(link.from)?.x ?? 0) + width(link.from)),
        0,
      )
      const x = snapUp(sources.length > 0 ? right + WIRE_GAP + lane : lane)
      const lead = sources[0]
      const leadAt = lead ? position.get(lead.from) : undefined
      const wanted =
        lead && leadAt
          ? leadAt.y + pinY(probe(lead.from), lead.fromHandle) - pinY(probe(key), lead.toHandle)
          : floor() + ROW_GAP * 2
      const span = { left: x - lane, right: x + width(key), slim: isSlim(key) && lane === 0 }
      const settle = (top: number): number => {
        let y = clear({ ...span, top: Math.max(top, origin) }, height(key))
        // An unordered element runs after the earlier ones: it moves down just far enough to keep that order.
        for (let late = !isOrdered(key); late; ) {
          late = false
          for (const earlier of unordered) {
            if (runsAfter(earlier, x, y)) continue
            const level = Math.trunc(x) > Math.trunc(earlier.x) ? earlier.y : earlier.y + POSITION_BAND
            y = clear({ ...span, top: Math.max(y + 1, level) }, height(key))
            late = true
          }
        }
        return y
      }
      let y = settle(wanted)
      /** Where the boxes drawn with the element go, as an offset from it. */
      const drawn = lazy
        .filter((link, index) => lazy.findIndex((other) => other.from === link.from) === index)
        .map((link) => ({
          from: link.from,
          x: snapDown(x - INPUT_GAP - link.column * columnWidth - width(link.from)),
          down: snap(pinY(probe(key), link.toHandle) - pinY(probe(link.from), link.fromHandle)),
        }))
      const above = Math.min(0, ...drawn.map((box) => box.down))
      const comments = headings.get(key) ?? []
      if (comments.length > 0) {
        const boxes = textColumns.get(key) ?? 0
        const left = Math.min(
          x,
          boxes > 0 ? snapDown(x - INPUT_GAP - (boxes - 1) * columnWidth - INPUT_WIDTH) : x,
          ...drawn.map((box) => box.x),
        )
        const room = roomFor(comments)
        const right = left + Math.max(...comments.map(width))
        const least = lead ? origin : Math.max(origin, floor() + ROW_GAP * 2)
        for (let attempt = 0; attempt < HEADING_TRIES; attempt++) {
          const top = y + above - room
          const free = clear({ left, right, top: Math.max(top, least), slim: false }, room - COMMENT_GAP)
          if (free <= top) break
          y = settle(y + free - top)
        }
        stack(comments, left, y + above - room)
        if (placedNode) {
          this.headed.set(
            placedNode.id,
            comments.flatMap((comment) => entries.get(comment)?.node.id ?? []),
          )
        }
      }
      position.set(key, { x, y })
      if (!isOrdered(key)) unordered.push({ x, y })
      for (const box of drawn) position.set(box.from, { x: box.x, y: y + box.down })
      const bottoms = drawn.map((box) => y + box.down + height(box.from))
      taken.push({ ...span, top: y + above, bottom: Math.max(y + height(key), ...bottoms) })
    }

    for (const key of placing) placeStatement(key)
    const settled = (): Node[] => [
      ...fixed,
      ...fresh.flatMap((entry) => {
        const at = position.get(keyOf(entry))
        return at ? [movedTo(entry.node, at)] : []
      }),
    ]
    const isComment = (key: string): boolean => entries.get(key)?.element.kind === 'comment'
    const atBottom = (key: string, top = snapUp(floor() + ROW_GAP * 2)): void => {
      position.set(key, { x: 0, y: top })
      taken.push({ left: 0, right: width(key), top, bottom: top + height(key), slim: false })
    }
    for (const key of order) {
      if (position.has(key) || isComment(key)) continue
      const beside = this.besideFixedPin(key, built, settled())
      if (beside) {
        position.set(key, beside)
        continue
      }
      const comments = (headings.get(key) ?? []).filter((comment) => !position.has(comment))
      const top = snapUp(floor() + ROW_GAP * 2)
      stack(comments, 0, top)
      atBottom(key, top + roomFor(comments))
    }
    for (const key of order) {
      if (position.has(key)) continue
      const head = headOf.get(key)
      const headAt = head ? (head.fixed ? head.node.position : position.get(keyOf(head))) : undefined
      if (!head || !headAt) {
        atBottom(key)
        continue
      }
      const obstacles = [...settled().map(rectOf), ...taken]
      const free = this.freeAbove(probe(key), rectOf(movedTo(head.node, headAt)), obstacles)
      if (free) {
        position.set(key, free)
        taken.push({ ...rectOf(movedTo(probe(key), free)), slim: false })
        continue
      }
      atBottom(key)
      const id = entries.get(key)?.element.id ?? key
      const at = unitPoint(position.get(key) ?? { x: 0, y: 0 })
      this.notes.push(
        `@${id}: no free place above @${head.element.id}, so the comment is at ${at}, below the diagram; place it with openplc pou move <pou> @${id} --above @id`,
      )
    }
    return built.map((entry) => {
      const at = position.get(keyOf(entry))
      return entry.fixed || !at ? entry : { ...entry, node: movedTo(entry.node, at) }
    })
  }

  /**
   * Where an input box or a continuation with no position goes when the first pin it feeds is on an element with
   * one: level with that pin, to its left, clear of `obstacles`.
   */
  private besideFixedPin(key: string, built: readonly Built[], obstacles: readonly Node[]): Point | undefined {
    const entry = built.find((each) => each.element.id.toLowerCase() === key)
    if (!entry || (entry.element.kind !== 'in' && entry.element.kind !== 'continuation')) return undefined
    for (const target of built) {
      if (!target.fixed) continue
      const feed = this.feeds(target).find(({ source }) => source.kind === 'element' && source.id.toLowerCase() === key)
      if (feed) return this.freeBeside(entry.node, target.node, feed.handle, feed.column, obstacles)
    }
    return undefined
  }

  /**
   * The free place for `comment` nearest to the one a gap above `head` with the same left edge, looking up and to
   * the left of it; a place is free when the comment stays a gap clear of every obstacle.
   */
  private freeAbove(comment: Node, head: Rect, obstacles: readonly Rect[]): Point | undefined {
    const { width, height } = sizeOf(comment)
    const first = { x: snapDown(head.left), y: snapDown(head.top - COMMENT_GAP - height) }
    let best: { at: Point; steps: number } | undefined
    for (let up = 0; up <= COMMENT_REACH.up; up++) {
      for (let left = 0; left <= COMMENT_REACH.left; left++) {
        if (best && up + left >= best.steps) break
        const at = { x: first.x - left * FBD_GRID, y: first.y - up * FBD_GRID }
        const rect = {
          left: at.x - COMMENT_GAP,
          top: at.y - COMMENT_GAP,
          right: at.x + width + COMMENT_GAP,
          bottom: at.y + height + COMMENT_GAP,
        }
        if (!obstacles.some((other) => rectsOverlap(rect, other))) best = { at, steps: up + left }
      }
    }
    return best?.at
  }

  /** The first free place for the box `node` level with `handle` of `target`, going left from its column. */
  private freeBeside(node: Node, target: Node, handle: string, column: number, obstacles: readonly Node[]): Point {
    const { width, height } = sizeOf(node)
    const columnWidth = this.columnWidths.get(target.id) ?? snapUp(Math.max(INPUT_WIDTH, width) + INPUT_GAP)
    const own = pinY(node, handleIds(node, 'outputHandles')[0] ?? '') - node.position.y
    const y = snap(pinY(target, handle) - own)
    const first = snapDown(target.position.x - INPUT_GAP - column * columnWidth - width)
    const rects = obstacles.map(rectOf)
    for (let attempt = 0; attempt < INPUT_TRIES; attempt++) {
      const x = first - attempt * columnWidth
      const rect = { left: x, top: y, right: x + width, bottom: y + height }
      if (!rects.some((other) => rectsOverlap(rect, other))) return { x, y }
    }
    return { x: first, y }
  }

  /** The input boxes at their place: the ones with no position go beside the pin they feed. */
  private placeBoxes(placed: readonly Built[], boxes: readonly InputBox[]): InputBox[] {
    const byId = new Map(placed.map((entry) => [entry.node.id, entry]))
    const done: InputBox[] = boxes.filter((box) => box.fixed)
    return boxes.map((box) => {
      if (box.fixed) return box
      const target = byId.get(box.target.node.id) ?? box.target
      // Beside a laid out element the box has its own column; beside one with a position it looks for a free place.
      const obstacles = target.fixed ? [...placed.map((entry) => entry.node), ...done.map((other) => other.node)] : []
      const at = this.freeBeside(box.node, target.node, box.handle, box.column, obstacles)
      const moved = { ...box, node: movedTo(box.node, at) }
      done.push(moved)
      return moved
    })
  }

  /** Refuses two elements that share area, unless neither changed place or size or they did in the live diagram. */
  private checkOverlaps(placed: readonly Built[], boxes: readonly InputBox[]): void {
    const live = new Map(this.liveNodes.map((node) => [node.id, node]))
    const nodes = [...placed.map((entry) => entry.node), ...boxes.map((box) => box.node)]
    const changed = new Set(
      nodes
        .filter((node) => {
          const old = live.get(node.id)
          if (!old) return true
          const before = snapPoint(old.position)
          const was = sizeOf(old)
          const is = sizeOf(node)
          return (
            before.x !== node.position.x ||
            before.y !== node.position.y ||
            was.width !== is.width ||
            was.height !== is.height
          )
        })
        .map((node) => node.id),
    )
    const pair = newOverlap(nodes, changed, this.liveNodes)
    if (!pair) return
    const describe = (node: Node): { name: string; at: FbdTextError['at'] } => {
      const entry = placed.find((each) => each.node.id === node.id)
      if (entry) return { name: `@${entry.element.id}`, at: entry.element.at }
      const box = boxes.find((each) => each.node.id === node.id)
      if (!box) return { name: node.id, at: { line: 1, column: 1 } }
      return { name: `the input box ${box.source.text} of @${box.target.element.id}`, at: box.source.at }
    }
    const [first, second] = changed.has(pair[0].id) ? pair : [pair[1], pair[0]]
    const where = (node: Node): string => {
      const { width, height } = sizeOf(node)
      return `${describe(node).name} at ${unitPoint(node.position)} (size ${units(width)} x ${units(height)})`
    }
    /** The OUT, INOUT and CONNECTOR lines with both ATs that `node` is on, as their element or their last source. */
    const bothOrNone = (node: Node): string[] => {
      const box = boxes.find((each) => each.node.id === node.id)
      const boxPlace = box?.source.place
      return placed.flatMap(({ element, node: own }) => {
        if (element.kind !== 'out' && element.kind !== 'inout' && element.kind !== 'connector') return []
        const last = element.sources[element.sources.length - 1]
        if (last?.kind !== 'expr' || last.place === undefined || element.place === undefined) return []
        const named = boxPlace !== undefined && last.text === box?.source.text && samePlace(last.place, boxPlace)
        return own.id === node.id || named ? [`@${element.id}`] : []
      })
    }
    const lines = [...new Set([first, second].flatMap(bothOrNone))]
    const both =
      lines.length > 0
        ? `; an OUT, INOUT or CONNECTOR line fed by a variable or literal takes both ATs or neither, so on ${lines.join(' and ')} remove both`
        : ''
    throw new FbdTextError(
      describe(first).at,
      `${where(first)} overlaps ${where(second)}: give one of them another position, or no AT to have it placed${both}`,
    )
  }

  /** The wires of the diagram, and the input box of every variable or literal source, not placed yet. */
  private wire(built: Built[]): { boxes: InputBox[]; edges: Edge[] } {
    const nodeOf = new Map(built.map((entry) => [entry.element.id.toLowerCase(), entry]))
    const boxes: InputBox[] = []
    const edges: Edge[] = []
    const reused = new Map<string, InputBox>()
    const elementIds = new Set(built.map((entry) => entry.node.id.toLowerCase()))

    // Each live wire is kept once: two wires between the same two pins are two wires.
    const used = new Set<Edge>()
    const drawn = new Map<string, InputBox>()
    const taken = new Set(this.liveEdges.map((edge) => edge.id))
    const into = (edge: Edge, target: Node, targetHandle: string): boolean =>
      !used.has(edge) && edge.target === target.id && (edge.targetHandle ?? '') === targetHandle

    const connect = (source: Node, sourceHandle: string, target: Node, targetHandle: string) => {
      const live = this.liveEdges.find(
        (edge) =>
          into(edge, target, targetHandle) && edge.source === source.id && (edge.sourceHandle ?? '') === sourceHandle,
      )
      if (live) {
        used.add(live)
        edges.push(stripEdge(live))
        return
      }
      const base = `xy-edge__${source.id}${sourceHandle}-${target.id}${targetHandle}`
      let id = base
      for (let copy = 2; taken.has(id); copy++) id = `${base}_${copy}`
      taken.add(id)
      edges.push({ id, source: source.id, sourceHandle, target: target.id, targetHandle, type: 'smoothstep' })
    }

    /** The live input box named `expr` on a wire into the pin that is not kept yet, with that wire. */
    const liveInput = (expr: string, target: Node, targetHandle: string): { node: Node; edge: Edge } | undefined => {
      for (const edge of this.liveEdges) {
        if (!into(edge, target, targetHandle)) continue
        const source = this.liveNode(edge.source)
        if (source?.type === 'input-variable' && variableName(source) === expr) return { node: source, edge }
      }
      return undefined
    }

    /** A box named again takes no second position. */
    const sameBox = (box: InputBox, source: Extract<FbdSource, { kind: 'expr' }>): void => {
      if (source.place === undefined || (box.source.place && samePlace(box.source.place, source.place))) return
      const was = box.source.place ? ` AT ${box.source.place.x},${box.source.place.y}` : ' with no position'
      throw new FbdTextError(
        source.at,
        `${source.text} is the input box also named on line ${box.source.at.line}${was}: give it the same position wherever it is named`,
      )
    }

    /** The boxes this write draws at a written position, by text and position: a source written the same is that box. */
    const placed = new Map<string, InputBox>()
    const placeKey = (source: Extract<FbdSource, { kind: 'expr' }>): string | undefined =>
      source.place ? `${source.text}\u0000${source.place.x},${source.place.y}` : undefined
    const outputOf = (node: Node): string => handleIds(node, 'outputHandles')[0] ?? 'output-variable'
    /** A live input box printed inside a pin with this text and position that no source took yet. */
    const spareBox = (source: Extract<FbdSource, { kind: 'expr' }>): Node | undefined => {
      const { place } = source
      if (!place) return undefined
      return this.liveNodes.find(
        (node) =>
          this.inlineBoxes.has(node.id) &&
          !reused.has(node.id) &&
          !elementIds.has(node.id.toLowerCase()) &&
          variableName(node) === source.text &&
          samePlace(toGrid(node.position), place),
      )
    }

    const bind = (source: FbdSource, entry: Built, targetHandle: string, column: number) => {
      const target = entry.node
      if (source.kind === 'expr') {
        const place = (node: Node): Node => (source.place ? movedTo(node, fromGrid(source.place)) : node)
        const box = (node: Node): InputBox => ({
          source,
          node: place(node),
          fixed: source.place !== undefined,
          target: entry,
          handle: targetHandle,
          column,
        })
        const at = placeKey(source)
        const keep = (made: InputBox): void => {
          boxes.push(made)
          if (at !== undefined && !placed.has(at)) placed.set(at, made)
        }
        const live = liveInput(source.text, target, targetHandle)
        // A live box whose id an element of the text now has is drawn anew, under an id of its own.
        if (live && !elementIds.has(live.node.id.toLowerCase())) {
          used.add(live.edge)
          edges.push(stripEdge(live.edge))
          const again = reused.get(live.node.id)
          if (again) return sameBox(again, source)
          const kept = box(withoutUiState(live.node))
          reused.set(live.node.id, kept)
          keep(kept)
          return
        }
        // The same text again on one pin is a second wire from the same new box.
        const key = `${target.id}\u0000${targetHandle}\u0000${source.text}`
        const there = at !== undefined ? placed.get(at) : undefined
        if (there) {
          if (!drawn.has(key)) drawn.set(key, there)
          connect(there.node, outputOf(there.node), target, targetHandle)
          return
        }
        const spare = spareBox(source)
        if (spare) {
          const kept = box(withoutUiState(spare))
          reused.set(spare.id, kept)
          keep(kept)
          drawn.set(key, kept)
          connect(kept.node, outputOf(kept.node), target, targetHandle)
          return
        }
        const again = drawn.get(key)
        if (again) {
          sameBox(again, source)
          connect(again.node, outputOf(again.node), target, targetHandle)
          return
        }
        const node = buildVariableNode({
          id: newGraphicalEditorNodeID('FBD'),
          position: { x: 0, y: 0 },
          variant: 'input-variable',
        })
        const made = box(
          withoutUiState({
            ...node,
            data: { ...node.data, variable: this.reference(source.text), numericId: this.nextNumericId() },
          }),
        )
        keep(made)
        drawn.set(key, made)
        connect(made.node, outputOf(made.node), target, targetHandle)
        return
      }
      const from = nodeOf.get(source.id.toLowerCase())
      if (!from) return
      const sourceHandle =
        from.element.kind === 'block'
          ? (handleIds(from.node, 'outputHandles').find((pin) => pin.toUpperCase() === source.pin?.toUpperCase()) ?? '')
          : (handleIds(from.node, 'outputHandles')[0] ?? '')
      connect(from.node, sourceHandle, target, targetHandle)
    }

    for (const entry of built) {
      for (const { source, handle, column } of this.feeds(entry)) bind(source, entry, handle, column)
    }
    return { boxes, edges }
  }

  private liveNode(id: string): Node | undefined {
    for (const node of this.liveById.values()) if (node.id === id) return node
    return undefined
  }
}

function stripEdge(edge: Edge): Edge {
  const { selected: _selected, ...rest } = edge
  return rest
}

/**
 * Builds the FBD body from its text. An element with `AT` goes there, in grid units; one without is laid out below
 * the others, or beside the pin it feeds when it is an input box. A diagram with no `AT` at all is laid out whole, its
 * boxes where `alignBoxes` puts them. Elements whose id names a live element of the same kind keep its node; the id
 * of a live input box that prints inside a pin names none. Input variable boxes are reused when the same variable
 * still feeds the same pin. Two elements that share area are refused when the text moved, added or resized one of
 * them. `notes` says when elements with no ORDER run in another order. Errors carry the line and column of the text.
 */
export function buildFbdFromText(
  text: FbdText,
  context: FbdTextContext,
  live: FBDRungState | undefined,
  options: FbdBuildOptions = {},
): FbdBuildResult {
  if (text.kind === 'readonly') {
    return { ok: false, error: new FbdTextError({ line: 1, column: 1 }, 'a read-only FBD body cannot be rebuilt') }
  }
  try {
    const builder = new FbdBuilder(context, live, options.typeChecks ?? true, options.asDrawn ?? false)
    const rung = builder.build(text, live?.comment ?? '')
    return { ok: true, rung, notes: [...builder.notes] }
  } catch (error) {
    if (error instanceof FbdTextError) return { ok: false, error }
    throw error
  }
}
