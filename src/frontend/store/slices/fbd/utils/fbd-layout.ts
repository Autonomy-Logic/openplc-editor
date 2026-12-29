import type { Edge, Node } from '@xyflow/react'

import { ldSinkOrder } from '../../../../../middleware/shared/utils/ladder-layout'

/** The canvas snap grid of the FBD editor, in pixels: one grid unit. */
export const FBD_GRID = 16
/** The least clearance to the right of an output pin, before rounding up to the grid. */
export const WIRE_GAP = 72
/** The clearance between an input box and the pin it feeds. */
export const INPUT_GAP = 48
export const ROW_GAP = 48
/** A box this close to the line of its pin, and not on it, is reported as misaligned. */
export const NEAR_MISS = 48

/** The clearance between a comment and the element it sits above. */
export const COMMENT_GAP = FBD_GRID
/** A comment whose nearest element is further than this is reported as far from the logic. */
export const COMMENT_FAR = ROW_GAP * 2
const COMMENT_MAX_WIDTH = 384
const COMMENT_MIN_HEIGHT = 48
/** The advance of one character and the height of one line of a comment, and the room around its text. */
const COMMENT_CHARACTER = 7.5
const COMMENT_LINE = 12
const COMMENT_INSET = { x: 32, y: 24 }

export interface Point {
  x: number
  y: number
}

export interface Rect {
  left: number
  top: number
  right: number
  bottom: number
}

/** A pin with the canvas point where its wire attaches, in pixels. */
export interface Pin {
  id: string
  x: number
  y: number
}

export interface Wire {
  edge: Edge
  source: Node
  sourcePin: Pin
  target: Node
  targetPin: Pin
}

interface Diagram {
  nodes: readonly Node[]
  edges: readonly Edge[]
}

const number = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined

export const snap = (value: number): number => Math.round(value / FBD_GRID) * FBD_GRID || 0
export const snapUp = (value: number): number => Math.ceil(value / FBD_GRID) * FBD_GRID || 0
export const snapDown = (value: number): number => Math.floor(value / FBD_GRID) * FBD_GRID || 0
export const snapPoint = (point: Point): Point => ({ x: snap(point.x), y: snap(point.y) })

/** The grid cell a pixel position rounds to. */
export const toGrid = (point: Point): Point => ({
  x: Math.round(point.x / FBD_GRID) || 0,
  y: Math.round(point.y / FBD_GRID) || 0,
})
export const fromGrid = (point: Point): Point => ({ x: point.x * FBD_GRID || 0, y: point.y * FBD_GRID || 0 })

/** A pixel length in grid units, with at most two decimals. */
export const units = (pixels: number): string => String(Math.round((pixels / FBD_GRID) * 100) / 100 || 0)
export const unitPoint = (point: Point): string => `${units(point.x)},${units(point.y)}`

export const isOnGrid = (node: Node): boolean => node.position.x % FBD_GRID === 0 && node.position.y % FBD_GRID === 0

export function sizeOf(node: Node): { width: number; height: number } {
  return {
    width: number(node.width) || number(node.measured?.width),
    height: number(node.height) || number(node.measured?.height),
  }
}

export function rectOf(node: Node): Rect {
  const { width, height } = sizeOf(node)
  return {
    left: node.position.x,
    top: node.position.y,
    right: node.position.x + width,
    bottom: node.position.y + height,
  }
}

/** Whether two rectangles share area; touching edges do not count. */
export const rectsOverlap = (a: Rect, b: Rect): boolean =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom

/** The gap between two rectangles, in pixels: 0 when they touch or share area. */
export function rectDistance(a: Rect, b: Rect): number {
  const across = Math.max(0, a.left - b.right, b.left - a.right)
  const down = Math.max(0, a.top - b.bottom, b.top - a.bottom)
  return Math.hypot(across, down)
}

/** How many rows `line` takes when it wraps at words in a box `perRow` characters wide. */
function wrappedRows(line: string, perRow: number): number {
  let rows = 1
  let used = 0
  for (const word of line.split(' ')) {
    if (used > 0 && used + 1 + word.length > perRow) {
      rows += 1
      used = 0
    }
    if (word.length > perRow) {
      rows += Math.ceil(word.length / perRow) - 1
      used = word.length % perRow || perRow
    } else {
      used += (used > 0 ? 1 : 0) + word.length
    }
  }
  return rows
}

/**
 * The size of a new comment box on the grid: as wide as its longest line, from `minWidth` up to 24 units, and as
 * tall as its lines need once they wrap.
 */
export function commentSize(text: string, minWidth: number): { width: number; height: number } {
  const lines = text.split('\n')
  const longest = lines.reduce((max, line) => Math.max(max, line.length), 0)
  const width = Math.min(
    Math.max(COMMENT_MAX_WIDTH, snapUp(minWidth)),
    Math.max(snapUp(minWidth), snapUp(longest * COMMENT_CHARACTER + COMMENT_INSET.x)),
  )
  const perRow = Math.max(1, Math.floor((width - COMMENT_INSET.x) / COMMENT_CHARACTER))
  const rows = lines.reduce((sum, line) => sum + wrappedRows(line, perRow), 0)
  return { width, height: Math.max(COMMENT_MIN_HEIGHT, snapUp(rows * COMMENT_LINE + COMMENT_INSET.y)) }
}

function pinList(node: Node, key: 'inputHandles' | 'outputHandles'): Pin[] {
  const handles: unknown = node.data[key]
  if (!Array.isArray(handles)) return []
  const x = key === 'inputHandles' ? node.position.x : node.position.x + sizeOf(node).width
  return handles.flatMap((handle: unknown): Pin[] => {
    const id = field(handle, 'id')
    if (typeof id !== 'string' || id === '') return []
    const relative = field(handle, 'relPosition')
    const y =
      relative !== undefined
        ? node.position.y + number(field(relative, 'y'))
        : number(field(field(handle, 'glbPosition'), 'y')) || node.position.y
    return [{ id, x, y }]
  })
}

/** The pins of an element: inputs attach on its left edge, outputs on its right edge. */
export const pinsOf = (node: Node): { inputs: Pin[]; outputs: Pin[] } => ({
  inputs: pinList(node, 'inputHandles'),
  outputs: pinList(node, 'outputHandles'),
})

const pinNamed = (pins: readonly Pin[], id: string | null | undefined): Pin | undefined =>
  pins.find((pin) => pin.id === (id ?? '')) ?? (pins.length === 1 ? pins[0] : undefined)

/** The canvas Y of a pin of `node`, or the top of the node when it has no such pin. */
export function pinY(node: Node, handle: string): number {
  const { inputs, outputs } = pinsOf(node)
  return [...inputs, ...outputs].find((pin) => pin.id === handle)?.y ?? node.position.y
}

function movedHandle(handle: unknown, position: Point): unknown {
  const relative = field(handle, 'relPosition')
  if (typeof handle !== 'object' || handle === null || relative === undefined) return handle
  return {
    ...handle,
    glbPosition: { x: position.x + number(field(relative, 'x')), y: position.y + number(field(relative, 'y')) },
  }
}

const HANDLE_LISTS = ['handles', 'inputHandles', 'outputHandles'] as const
const HANDLES = ['inputConnector', 'outputConnector'] as const

/** `node` at `position`, its pins moved with it; the same object when it is already there. */
export function movedTo(node: Node, position: Point): Node {
  if (node.position.x === position.x && node.position.y === position.y) return node
  const data: Record<string, unknown> = { ...node.data }
  for (const key of HANDLE_LISTS) {
    const list = data[key]
    if (Array.isArray(list)) data[key] = list.map((handle: unknown) => movedHandle(handle, position))
  }
  for (const key of HANDLES) if (data[key] !== undefined) data[key] = movedHandle(data[key], position)
  return { ...node, position: { x: position.x, y: position.y }, data }
}

/** Every node on the grid; a node already on it is the same object. */
export function snappedNodes(nodes: readonly Node[]): Node[] {
  return nodes.map((node) => movedTo(node, snapPoint(node.position)))
}

/** The wires of the diagram with the pins they join; a wire whose end is missing is left out. */
export function wiresOf(diagram: Diagram): Wire[] {
  const byId = new Map(diagram.nodes.map((node) => [node.id, node]))
  return diagram.edges.flatMap((edge): Wire[] => {
    const source = byId.get(edge.source)
    const target = byId.get(edge.target)
    if (!source || !target) return []
    const sourcePin = pinNamed(pinsOf(source).outputs, edge.sourceHandle)
    const targetPin = pinNamed(pinsOf(target).inputs, edge.targetHandle)
    return sourcePin && targetPin ? [{ edge, source, sourcePin, target, targetPin }] : []
  })
}

/** Every pair of nodes whose rectangles share area. */
export function overlappingPairs(nodes: readonly Node[]): [Node, Node][] {
  const pairs: [Node, Node][] = []
  const rects = nodes.map(rectOf)
  for (let first = 0; first < nodes.length; first++) {
    for (let second = first + 1; second < nodes.length; second++) {
      if (rectsOverlap(rects[first], rects[second])) pairs.push([nodes[first], nodes[second]])
    }
  }
  return pairs
}

const pairKey = (a: string, b: string): string => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`)

/**
 * The first pair of `nodes` that overlaps, has a node of `changed` in it and did not already overlap in `before`.
 */
export function newOverlap(
  nodes: readonly Node[],
  changed: ReadonlySet<string>,
  before: readonly Node[],
): [Node, Node] | undefined {
  if (changed.size === 0) return undefined
  const old = new Map(before.map((node) => [node.id, rectOf(node)]))
  const rects = new Map(nodes.map((node) => [node.id, rectOf(node)]))
  const seen = new Set<string>()
  for (const node of nodes) {
    if (!changed.has(node.id)) continue
    const rect = rects.get(node.id)
    if (!rect) continue
    for (const other of nodes) {
      if (other.id === node.id || seen.has(pairKey(node.id, other.id))) continue
      seen.add(pairKey(node.id, other.id))
      const otherRect = rects.get(other.id)
      if (!otherRect || !rectsOverlap(rect, otherRect)) continue
      const oldRect = old.get(node.id)
      const oldOther = old.get(other.id)
      if (oldRect && oldOther && rectsOverlap(oldRect, oldOther)) continue
      return [node, other]
    }
  }
  return undefined
}

const BOX_TYPES: ReadonlySet<string> = new Set([
  'input-variable',
  'output-variable',
  'inout-variable',
  'connector',
  'continuation',
])

/** Whether the node is a variable box, a connector or a continuation: what `alignBoxes` moves. */
export const isBox = (node: Node): boolean => BOX_TYPES.has(node.type ?? '')

export type BoxAnchor = { ok: true; side: 'feeds' | 'reads'; wire: Wire } | { ok: false; reason: string }

/**
 * The one wire a box is placed by: the pin an input box or a continuation feeds, the pin an output box, an in-out box
 * or a connector reads. An in-out box that reads nothing is placed by no wire: what reads it is placed by it.
 */
export function boxAnchor(node: Node, wires: readonly Wire[]): BoxAnchor {
  const feedsOnly = node.type === 'input-variable' || node.type === 'continuation'
  const side = feedsOnly ? 'feeds' : 'reads'
  const own = wires.filter((wire) => (feedsOnly ? wire.source.id : wire.target.id) === node.id)
  if (own.length === 1) return { ok: true, side, wire: own[0] }
  if (own.length > 1) return { ok: false, reason: `it is wired to ${own.length} pins` }
  const feeds = node.type === 'inout-variable' && wires.some((wire) => wire.source.id === node.id)
  return {
    ok: false,
    reason: feeds ? 'it reads no pin, and what it feeds is placed by it' : 'it is not wired to a pin',
  }
}

/**
 * Where a box sits level with the pin of its anchor wire, at the standard gap beside it: the input gap left of the
 * pin it feeds or right of the box it reads, the wire gap right of the block it reads.
 */
export function besidePin(node: Node, anchor: Extract<BoxAnchor, { ok: true }>): Point {
  const { width } = sizeOf(node)
  if (anchor.side === 'feeds') {
    const own = anchor.wire.sourcePin.y - node.position.y
    return {
      x: snapDown(anchor.wire.target.position.x - INPUT_GAP - width),
      y: snap(anchor.wire.targetPin.y - own),
    }
  }
  const own = anchor.wire.targetPin.y - node.position.y
  const gap = isBox(anchor.wire.source) ? INPUT_GAP : WIRE_GAP
  return { x: snapUp(rectOf(anchor.wire.source).right + gap), y: snap(anchor.wire.sourcePin.y - own) }
}

export interface NodeMove {
  id: string
  from: Point
  to: Point
}

/** The nodes of `after` that are somewhere else than in `before`. */
export function movesBetween(before: readonly Node[], after: readonly Node[]): NodeMove[] {
  const old = new Map(before.map((node) => [node.id, node.position]))
  return after.flatMap((node): NodeMove[] => {
    const from = old.get(node.id)
    return from && (from.x !== node.position.x || from.y !== node.position.y)
      ? [{ id: node.id, from, to: node.position }]
      : []
  })
}

export interface AlignResult {
  nodes: Node[]
  moves: NodeMove[]
  /** `order` marks a box left where it is only to keep the run order. */
  skipped: { id: string; reason: string; order?: true }[]
}

const ALIGN_TRIES = 40
const ALIGN_PASSES = 20
/** The width of a variable box with a short name. */
export const BOX_WIDTH = 128

const SINK_TYPES: ReadonlySet<string> = new Set(['output-variable', 'inout-variable', 'connector'])
const sinkOrder = (nodes: readonly Node[]): string => ldSinkOrder([{ nodes }]).join('\u0000')

/** Place number `slot` of a box: a column left along the line of the pin it feeds, a unit down from the pin it reads. */
function slotOf(node: Node, anchor: Extract<BoxAnchor, { ok: true }>, slot: number): Point {
  const ideal = besidePin(node, anchor)
  const { width } = sizeOf(node)
  return anchor.side === 'feeds'
    ? { x: ideal.x - slot * snapUp(Math.max(BOX_WIDTH, width) + INPUT_GAP), y: ideal.y }
    : { x: ideal.x, y: ideal.y + slot * FBD_GRID }
}

/**
 * The boxes to place, each after the box its anchor wire ends on. Of two boxes that anchor on the wire between them
 * the one that reads stays, and so does the box that closes a longer loop of anchors.
 */
function alignOrder(plans: Map<string, Extract<BoxAnchor, { ok: true }>>): string[] {
  const anchorOf = (id: string): string | undefined => {
    const plan = plans.get(id)
    if (!plan) return undefined
    const other = plan.side === 'feeds' ? plan.wire.target.id : plan.wire.source.id
    return plans.has(other) ? other : undefined
  }
  for (const [id, plan] of [...plans]) {
    if (plan.side === 'reads' && plans.get(plan.wire.source.id)?.wire === plan.wire) plans.delete(id)
  }
  const order: string[] = []
  const done = new Set<string>()
  for (const start of [...plans.keys()]) {
    const chain: string[] = []
    let id: string | undefined = start
    while (id !== undefined && plans.has(id) && !done.has(id) && !chain.includes(id)) {
      chain.push(id)
      id = anchorOf(id)
    }
    if (id !== undefined && chain.includes(id)) {
      const closing = chain.pop()
      if (closing !== undefined) plans.delete(closing)
    }
    for (const each of chain.reverse()) {
      done.add(each)
      order.push(each)
    }
  }
  return order
}

/**
 * Puts each chosen box, or every box, level with the pin it is wired to at the standard gap. A box whose place is
 * taken goes further left along the line of the pin it feeds, or below its place beside the pin it reads; a place is
 * free when the box stays a unit clear above and below. With `keepOrder`, a box stays where a move would change the
 * order elements with no ORDER run in. The passes repeat until nothing moves, so a second run moves nothing.
 */
export function alignBoxes(
  diagram: Diagram,
  chosen?: ReadonlySet<string>,
  keepOrder = chosen === undefined,
): AlignResult {
  const nodes = snappedNodes(diagram.nodes)
  const index = new Map(nodes.map((node, at) => [node.id, at]))
  const wires = wiresOf({ nodes, edges: diagram.edges })
  const skipped: AlignResult['skipped'] = []
  const candidates = nodes.filter((node) => isBox(node) && (chosen === undefined || chosen.has(node.id)))
  const plans = new Map<string, Extract<BoxAnchor, { ok: true }>>()
  for (const node of candidates) {
    const anchor = boxAnchor(node, wires)
    if (anchor.ok) plans.set(node.id, anchor)
    else skipped.push({ id: node.id, reason: anchor.reason })
  }
  const order = alignOrder(plans)
  const nodeOf = (id: string): Node | undefined => {
    const at = index.get(id)
    return at === undefined ? undefined : nodes[at]
  }
  /** The anchor wire of a plan between its two elements where they are now. */
  const current = (plan: Extract<BoxAnchor, { ok: true }>): Extract<BoxAnchor, { ok: true }> => {
    const source = nodeOf(plan.wire.edge.source)
    const target = nodeOf(plan.wire.edge.target)
    if (!source || !target) return plan
    const sourcePin = pinNamed(pinsOf(source).outputs, plan.wire.edge.sourceHandle)
    const targetPin = pinNamed(pinsOf(target).inputs, plan.wire.edge.targetHandle)
    if (!sourcePin || !targetPin) return plan
    return { ...plan, wire: { edge: plan.wire.edge, source, sourcePin, target, targetPin } }
  }

  let failed = new Map<string, { reason: string; order?: true }>()
  for (let pass = 0, moved = true; pass < ALIGN_PASSES && moved; pass++) {
    moved = false
    failed = new Map()
    const rects = nodes.map(rectOf)
    for (const id of order) {
      const at = index.get(id)
      const plan = plans.get(id)
      if (at === undefined || !plan) continue
      const node = nodes[at]
      const anchor = current(plan)
      const { width, height } = sizeOf(node)
      const free = (place: Point): boolean => {
        const here = place.x === node.position.x && place.y === node.position.y
        const clearance = here ? 0 : FBD_GRID
        const rect = {
          left: place.x,
          top: place.y - clearance,
          right: place.x + width,
          bottom: place.y + height + clearance,
        }
        return !rects.some((other, each) => each !== at && rectsOverlap(rect, other))
      }
      let place: Point | undefined
      for (let slot = 0; slot < ALIGN_TRIES && !place; slot++) {
        const tried = slotOf(node, anchor, slot)
        if (free(tried)) place = tried
      }
      if (!place) {
        const where = anchor.side === 'feeds' ? 'on the line of its pin' : 'level with its pin or below it'
        failed.set(id, { reason: `there is no free place ${where}` })
        continue
      }
      if (place.x === node.position.x && place.y === node.position.y) continue
      const next = movedTo(node, place)
      if (keepOrder && SINK_TYPES.has(node.type ?? '')) {
        const before = sinkOrder(nodes)
        nodes[at] = next
        if (sinkOrder(nodes) !== before) {
          nodes[at] = node
          failed.set(id, { reason: 'there it would run in another order', order: true })
          continue
        }
      }
      nodes[at] = next
      rects[at] = rectOf(next)
      moved = true
    }
  }
  for (const [id, why] of failed) skipped.push({ id, ...why })
  return { nodes, moves: movesBetween(diagram.nodes, nodes), skipped }
}
