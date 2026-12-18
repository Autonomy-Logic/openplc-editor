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

export type FbdBuildResult = { ok: true; rung: FBDRungState } | { ok: false; error: FbdTextError }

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

/** Sinks in the order the compiler runs them, then the other elements by position. */
function inEmissionOrder(nodes: readonly Node[]): Node[] {
  const { ordered, others } = ldSinkBuckets([{ nodes }])
  const sinks = [...ordered, ...others]
  const placed = new Set(sinks.map((node) => node.id))
  const byPosition = (a: Node, b: Node) => a.position.y - b.position.y || a.position.x - b.position.x
  const rest = nodes.filter((node) => !placed.has(node.id))
  const leading = rest.filter((node) => node.type !== 'comment').sort(byPosition)
  const comments = rest.filter((node) => node.type === 'comment').sort(byPosition)
  return [...leading, ...sinks, ...comments]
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
function textIds(nodes: readonly Node[]): Map<string, string> {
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
  const ids = textIds(rung.nodes)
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

  /** One source per wire into `handle` of a block, or into a box or connector, in the order the diagram holds them. */
  const sourcesOf = (node: Node, handle: string | undefined): FbdSource[] => {
    const edges = incoming.get(handle !== undefined ? `${node.id}\u0000${handle}` : node.id) ?? []
    const at = { line: 0, column: 0 }
    return edges.flatMap((edge): FbdSource[] => {
      const source = byId.get(edge.source)
      if (!source) return []
      if (kindOf(source) === 'in' && variableName(source) !== '') {
        return [{ kind: 'expr', text: variableName(source), at }]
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
  for (const node of inEmissionOrder(rung.nodes)) {
    const id = ids.get(node.id) ?? node.id
    const order = count(node.data, 'executionOrder')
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
        })
        break
      }
      case 'in':
        if (!outgoing.has(node.id) || variableName(node) === '') {
          elements.push({ kind: 'in', id, expr: variableName(node), order, at })
        }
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
        })
        break
      }
      case 'connector':
        elements.push({ kind: 'connector', id, name: variableName(node), sources: sourcesOf(node, undefined), at })
        break
      case 'continuation':
        elements.push({ kind: 'continuation', id, name: variableName(node), at })
        break
      case 'comment':
        elements.push({ kind: 'comment', id, text: text(node.data, 'content'), at })
        break
    }
  }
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

const WIRE_GAP = 72
/** The compiler runs unordered elements by Y first unless they are within this many units, then by X. */
const POSITION_BAND = 10
const ROW_GAP = 40
const INPUT_GAP = 48
const INPUT_WIDTH = 128

interface Built {
  element: FbdElement
  node: Node
  kept: boolean
}

function withoutUiState(node: Node): Node {
  const { selected: _selected, dragging: _dragging, ...rest } = node
  return { ...rest, selected: false }
}

const handleY = (node: Node, handle: string): number => {
  const handles = node.data.handles
  if (Array.isArray(handles)) {
    for (const raw of handles) {
      const found = record(raw)
      if (text(found, 'id') !== handle) continue
      const position = record(found?.glbPosition)
      if (position) return count(position, 'y')
    }
  }
  return node.position.y
}

class FbdBuilder {
  private readonly liveById = new Map<string, Node>()
  private readonly liveEdges: Edge[]
  private readonly elements = new Map<string, FbdElement>()
  private numeric: number
  private readonly blockSignatures = new Map<string, BlockVariant>()
  /** The width of one column of input boxes beside each newly placed node, by node id. */
  private readonly columnWidths = new Map<string, number>()

  private readonly resolveBlock: FbdTextContext['resolveBlock']

  constructor(
    private readonly context: FbdTextContext,
    live: FBDRungState | undefined,
    private readonly typeChecks: boolean,
    private readonly asDrawn: boolean,
  ) {
    // A type the project no longer defines keeps the pins of a live block of that type.
    this.resolveBlock = withDrawnBlocks(context.resolveBlock, live?.nodes ?? [])
    this.liveEdges = live?.edges ?? []
    if (live) {
      const ids = textIds(live.nodes)
      for (const node of live.nodes) this.liveById.set((ids.get(node.id) ?? node.id).toLowerCase(), node)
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
    const placed = this.layout(built)
    const { nodes, edges } = this.wire(placed)
    return { comment, nodes, edges, selectedNodes: [] }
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
    const live = this.liveById.get(element.id.toLowerCase())
    const same = live !== undefined && kindOf(live) === element.kind ? live : undefined
    const id = same?.id ?? live?.id ?? (isFbdId(element.id) ? element.id : newGraphicalEditorNodeID('FBD'))
    const position = same?.position ?? { x: 0, y: 0 }
    const numericId = same ? text(same.data, 'numericId') || this.nextNumericId() : this.nextNumericId()
    const finish = (node: Node): Built => ({
      element,
      node: withoutUiState({ ...node, data: { ...node.data, numericId } }),
      kept: same !== undefined,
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
        const base = same ?? buildCommentNode({ id, position })
        return finish({ ...base, data: { ...base.data, content: element.text } })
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
   * Lays out the new elements below the kept ones as a ladder reads: a statement element goes to the right of what
   * feeds it, on the line of the pin it reads, and a chain with no source starts a new row below. Unordered statement
   * elements keep the position order of the text, since that is the order they run in. Depends only on that order, on
   * ORDER values and on the wiring, so printing a built diagram and building it again gives the same layout.
   */
  private layout(built: Built[]): Built[] {
    const fresh = built.filter((entry) => !entry.kept)
    if (fresh.length === 0) return built
    const keyOf = (entry: Built): string => entry.element.id.toLowerCase()
    const probes = new Map(fresh.map((entry) => [keyOf(entry), this.moved(entry, { x: 0, y: 0 })]))
    const entries = new Map(fresh.map((entry) => [keyOf(entry), entry]))
    const probe = (key: string): Node => probes.get(key) ?? { id: key, position: { x: 0, y: 0 }, data: {} }
    const width = (key: string): number => probe(key).width ?? 0
    const height = (key: string): number => probe(key).height ?? 0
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
    }
    const kept = built.filter((entry) => entry.kept)
    const start = kept.reduce((max, entry) => Math.max(max, entry.node.position.y + (entry.node.height ?? 0)), 0)
    const origin = kept.length > 0 ? start + ROW_GAP * 2 : 0
    const boxes: Box[] = []
    const position = new Map<string, { x: number; y: number }>()
    const unordered: { x: number; y: number }[] = []
    const floor = (): number => boxes.reduce((max, box) => Math.max(max, box.bottom), origin - ROW_GAP * 2)
    const clear = (box: Omit<Box, 'bottom'>, size: number): number => {
      let top = box.top
      for (let moved = true; moved; ) {
        moved = false
        for (const other of boxes) {
          const beside = box.left < other.right && box.right > other.left
          if (beside && top < other.bottom + ROW_GAP && top + size + ROW_GAP > other.top) {
            top = other.bottom + ROW_GAP
            moved = true
          }
        }
      }
      return top
    }
    const runsAfter = (earlier: { x: number; y: number }, x: number, y: number): boolean => {
      const gap = Math.trunc(y) - Math.trunc(earlier.y)
      return Math.abs(gap) >= POSITION_BAND ? gap > 0 : Math.trunc(x) > Math.trunc(earlier.x)
    }

    const placeStatement = (key: string, seen: ReadonlySet<string> = new Set()): void => {
      if (position.has(key) || seen.has(key)) return
      const links = linksTo.get(key) ?? []
      for (const link of links) {
        if (isStatement(link.from) && isOrdered(link.from)) placeStatement(link.from, new Set([...seen, key]))
      }
      const sources = links.filter((link) => isStatement(link.from) && position.has(link.from))
      const lazy = links.filter((link) => !isStatement(link.from) && !position.has(link.from))
      const columnWidth = Math.max(INPUT_WIDTH, ...lazy.map((link) => width(link.from))) + INPUT_GAP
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
      const x = sources.length > 0 ? right + WIRE_GAP + lane : lane
      const lead = sources[0]
      const leadAt = lead ? position.get(lead.from) : undefined
      const wanted =
        lead && leadAt
          ? leadAt.y + handleY(probe(lead.from), lead.fromHandle) - handleY(probe(key), lead.toHandle)
          : floor() + ROW_GAP * 2
      const span = { left: x - lane, right: x + width(key) }
      let y = clear({ ...span, top: Math.max(wanted, origin) }, height(key))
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
      position.set(key, { x, y })
      if (!isOrdered(key)) unordered.push({ x, y })
      for (const link of lazy) {
        if (position.has(link.from)) continue
        position.set(link.from, {
          x: x - INPUT_GAP - link.column * columnWidth - width(link.from),
          y: y + handleY(probe(key), link.toHandle) - handleY(probe(link.from), link.fromHandle),
        })
      }
      const tops = lazy.map((link) => position.get(link.from)?.y ?? y)
      const bottoms = lazy.map((link) => (position.get(link.from)?.y ?? y) + height(link.from))
      boxes.push({ ...span, top: Math.min(y, ...tops), bottom: Math.max(y + height(key), ...bottoms) })
    }

    const order = fresh.map(keyOf)
    for (const key of order) if (isStatement(key) && !isOrdered(key)) placeStatement(key)
    const ordered = order.filter((key) => isStatement(key) && isOrdered(key))
    const orderOf = (key: string): number => {
      const element = entries.get(key)?.element
      return element !== undefined && 'order' in element ? (element.order ?? 0) : 0
    }
    for (const key of ordered.sort((a, b) => orderOf(a) - orderOf(b))) placeStatement(key)
    for (const key of order) {
      if (position.has(key)) continue
      const y = floor() + ROW_GAP * 2
      position.set(key, { x: 0, y })
      boxes.push({ left: 0, right: width(key), top: y, bottom: y + height(key) })
    }

    return built.map((entry) => {
      const at = position.get(keyOf(entry))
      return entry.kept || !at ? entry : { ...entry, node: this.moved(entry, at) }
    })
  }

  private moved(entry: Built, position: { x: number; y: number }): Node {
    const { element, node } = entry
    if (element.kind === 'block') {
      const rebuilt = buildBlockNode({
        id: node.id,
        position,
        variant: this.signature(element),
        executionControl: element.executionControl,
      })
      return withoutUiState({
        ...rebuilt,
        data: { ...rebuilt.data, ...pick(node.data, ['variable', 'executionOrder', 'numericId']) },
      })
    }
    const variant = text(node.data, 'variant')
    const fresh =
      element.kind === 'comment'
        ? buildCommentNode({ id: node.id, position })
        : element.kind === 'connector' || element.kind === 'continuation'
          ? buildConnectionNode({ id: node.id, position, variant: element.kind, label: element.name })
          : buildVariableNode({
              id: node.id,
              position,
              variant:
                variant === 'output-variable'
                  ? 'output-variable'
                  : variant === 'inout-variable'
                    ? 'inout-variable'
                    : 'input-variable',
            })
    const geometry = pick(fresh.data, ['handles', 'inputHandles', 'outputHandles', 'inputConnector', 'outputConnector'])
    return withoutUiState({ ...node, position, data: { ...node.data, ...geometry } })
  }

  private wire(built: Built[]): { nodes: Node[]; edges: Edge[] } {
    const nodeOf = new Map(built.map((entry) => [entry.element.id.toLowerCase(), entry]))
    const inputs: Node[] = []
    const edges: Edge[] = []
    const reused = new Map<string, Node>()

    // Each live wire is kept once: two wires between the same two pins are two wires.
    const used = new Set<Edge>()
    const drawn = new Map<string, Node>()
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

    const bind = (source: FbdSource, target: Node, targetHandle: string, column: number) => {
      if (source.kind === 'expr') {
        const live = liveInput(source.text, target, targetHandle)
        if (live) {
          used.add(live.edge)
          edges.push(stripEdge(live.edge))
          if (!reused.has(live.node.id)) {
            const kept = withoutUiState(live.node)
            reused.set(live.node.id, kept)
            inputs.push(kept)
          }
          return
        }
        // The same text again on one pin is a second wire from the same new box.
        const key = `${target.id}\u0000${targetHandle}\u0000${source.text}`
        const again = drawn.get(key)
        if (again) {
          connect(again, handleIds(again, 'outputHandles')[0] ?? 'output-variable', target, targetHandle)
          return
        }
        const columnWidth = this.columnWidths.get(target.id) ?? INPUT_WIDTH + INPUT_GAP
        const position = {
          x: target.position.x - INPUT_GAP - column * columnWidth - INPUT_WIDTH,
          y: handleY(target, targetHandle) - 16,
        }
        const node = buildVariableNode({ id: newGraphicalEditorNodeID('FBD'), position, variant: 'input-variable' })
        const made = withoutUiState({
          ...node,
          data: { ...node.data, variable: this.reference(source.text), numericId: this.nextNumericId() },
        })
        inputs.push(made)
        drawn.set(key, made)
        connect(made, handleIds(made, 'outputHandles')[0] ?? 'output-variable', target, targetHandle)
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
      for (const { source, handle, column } of this.feeds(entry)) bind(source, entry.node, handle, column)
    }
    return { nodes: [...inputs, ...built.map((entry) => entry.node)], edges }
  }

  private liveNode(id: string): Node | undefined {
    for (const node of this.liveById.values()) if (node.id === id) return node
    return undefined
  }
}

function pick(data: Data, keys: readonly string[]): Data {
  return Object.fromEntries(keys.filter((key) => key in data).map((key) => [key, data[key]]))
}

function stripEdge(edge: Edge): Edge {
  const { selected: _selected, ...rest } = edge
  return rest
}

/**
 * Builds the FBD body from its text. Elements whose id names a live element of the same kind keep its node, position
 * and size; new ones are laid out below. Input variable boxes are reused when the same variable still feeds the same
 * pin. Errors carry the line and column of the text.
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
    return {
      ok: true,
      rung: new FbdBuilder(context, live, options.typeChecks ?? true, options.asDrawn ?? false).build(
        text,
        live?.comment ?? '',
      ),
    }
  } catch (error) {
    if (error instanceof FbdTextError) return { ok: false, error }
    throw error
  }
}
