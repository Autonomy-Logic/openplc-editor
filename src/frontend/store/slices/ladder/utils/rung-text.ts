import type { PLCVariable, RungLadderState } from '../../../../../middleware/shared/ports/types'
import type { LadderLabelSource } from '../../../../../middleware/shared/utils/ladder-layout'
import {
  getArray,
  getRecord,
  getString,
  isRecord,
} from '../../../../../middleware/shared/utils/ladder-layout/node-data'
import { type LdElement, readRungStructure } from '../../../../../middleware/shared/utils/ladder-layout/structure'
import { nodesBuilder } from '../../../../components/_atoms/graphical-editor/ladder/node-builders'
import type {
  BlockNode,
  BlockVariant,
  CoilNode,
  ContactNode,
  LadderBlockConnectedVariables,
} from '../../../../components/_atoms/graphical-editor/ladder/utils/types'
import { getLiteralType } from '../../../../utils/keywords'
import {
  type CoilVariant,
  type ContactVariant,
  type LadderExpr,
  LadderTextError,
  parseRungs,
  type PinBinding,
  type Position,
  printRung,
  type RungText,
  type SeriesExpr,
} from '../../../../utils/ladder-text/syntax'
import { newGraphicalEditorNodeID } from '../../../../utils/new-graphical-editor-node-id'
import {
  buildLadderRung,
  extensibleInputCount,
  type LadderPinNetwork,
  withExtensibleInputCount,
} from '../../../../utils/PLC/xml-parser/language/ladder-xml'
import type { SeriesParallel } from '../../../../utils/PLC/xml-parser/language/series-parallel'

/** What converting between a rung's diagram and its text needs to know about the POU. */
export interface RungTextContext {
  /** The POU's variables and the globals it sees, by name. */
  variables: readonly PLCVariable[]
  resolveBlock: (type: string) => BlockVariant | undefined
  labelSource: LadderLabelSource
}

type Element = ContactNode | CoilNode | BlockNode<BlockVariant>

const CONTACT_VARIANTS: readonly ContactVariant[] = ['default', 'negated', 'risingEdge', 'fallingEdge']
const COIL_VARIANTS: readonly CoilVariant[] = [...CONTACT_VARIANTS, 'set', 'reset']
const ORIGIN = { posX: 0, posY: 0, handleX: 0, handleY: 0 }
const NOWHERE: Position = { line: 1, column: 1 }

const isContactVariant = (value: string | undefined): value is ContactVariant =>
  CONTACT_VARIANTS.some((variant) => variant === value)
const isCoilVariant = (value: string | undefined): value is CoilVariant =>
  COIL_VARIANTS.some((variant) => variant === value)

const findVariable = (variables: readonly PLCVariable[], name: string): PLCVariable | undefined =>
  variables.find((variable) => variable.name.toLowerCase() === name.toLowerCase())

class Inexpressible extends Error {}

/* ───────────────────────────── diagram → text ───────────────────────────── */

const variableName = (data: Record<string, unknown>): string => getString(getRecord(data, 'variable'), 'name') ?? ''

function handleOrder(data: Record<string, unknown>): string[] {
  const ids = (key: string): string[] =>
    (getArray(data, key) ?? []).flatMap((handle) => {
      const id = isRecord(handle) ? getString(handle, 'id') : undefined
      return id === undefined ? [] : [id]
    })
  return [...ids('inputHandles'), ...ids('outputHandles')]
}

/** A block's pin bindings, in its handle order: the variable box on a pin, or the network wired to it. */
function pinsOf(element: Extract<LdElement, { kind: 'block' }>): PinBinding[] {
  const order = handleOrder(element.node.data)
  const pins: PinBinding[] = []
  for (const row of element.rows) {
    for (const [pin, direction] of [
      [row.input, 'input'],
      [row.output, 'output'],
    ] as const) {
      if (pin === undefined) continue
      const value = pin.variable === undefined ? '' : variableName(pin.variable.data)
      if (pin.network !== undefined) {
        if (value !== '' || pin.network.railHandleId === undefined || pin.network.elements.length === 0) {
          throw new Inexpressible()
        }
        pins.push({ pin: pin.handleId, direction, value: '', network: seriesText(pin.network.elements), at: NOWHERE })
      } else if (value !== '') {
        pins.push({ pin: pin.handleId, direction, value, at: NOWHERE })
      }
    }
  }
  const rank = (pin: PinBinding): number => {
    const index = order.indexOf(pin.pin)
    return index < 0 ? order.length : index
  }
  return pins.sort((x, y) => rank(x) - rank(y) || x.pin.localeCompare(y.pin))
}

function elementText(element: LdElement): LadderExpr {
  if (element.kind === 'cell') {
    const { node } = element
    const name = variableName(node.data)
    const variant = getString(node.data, 'variant') ?? 'default'
    if (name === '') throw new Inexpressible()
    if (node.type === 'contact' && isContactVariant(variant)) return { kind: 'contact', name, variant, at: NOWHERE }
    if (node.type === 'coil' && isCoilVariant(variant)) return { kind: 'coil', name, variant, at: NOWHERE }
    throw new Inexpressible()
  }
  if (element.kind === 'block') {
    const { node } = element
    const variant = getRecord(node.data, 'variant')
    const type = getString(variant, 'name')
    if (type === undefined) throw new Inexpressible()
    const instance = getString(variant, 'type') === 'function-block' ? variableName(node.data) : undefined
    return {
      kind: 'block',
      type,
      instance,
      executionControl: node.data.executionControl === true,
      pins: pinsOf(element),
      at: NOWHERE,
    }
  }
  if (element.branches.some((branch) => branch.length === 0)) throw new Inexpressible()
  return { kind: 'parallel', branches: element.branches.map(seriesText), at: NOWHERE }
}

function seriesText(elements: LdElement[]): SeriesExpr {
  return { kind: 'series', items: elements.map(elementText), at: NOWHERE }
}

function visitedIds(elements: LdElement[], into: Set<string>): Set<string> {
  for (const element of elements) {
    if (element.kind === 'group') {
      for (const node of [...element.opens, ...element.closes]) into.add(node.id)
      for (const branch of element.branches) visitedIds(branch, into)
    } else {
      into.add(element.node.id)
      if (element.kind === 'block') {
        for (const row of element.rows) {
          if (row.input?.network) visitedIds(row.input.network.elements, into)
          if (row.output?.network) visitedIds(row.output.network.elements, into)
        }
      }
    }
  }
  return into
}

const DRAWN_TYPES = new Set(['contact', 'coil', 'block', 'parallel'])

/** The expression of a rung, or undefined when the text form cannot say everything the diagram does. */
function rungExpression(rung: RungLadderState): SeriesExpr | undefined {
  const structure = readRungStructure(rung)
  const visited = visitedIds(structure.main, new Set())
  const stray = rung.nodes.some((node) => DRAWN_TYPES.has(node.type ?? '') && !visited.has(node.id))
  if (stray) return undefined
  if (structure.main.length === 0 && structure.railHandles.size > 0) return undefined
  try {
    return seriesText(structure.main)
  } catch (error) {
    if (error instanceof Inexpressible) return undefined
    throw error
  }
}

/** Whether the printed rung is text the parser reads, and reads as the same rung. */
function parsesBack(printed: string): boolean {
  try {
    const rungs = parseRungs(printed)
    return rungs.length === 1 && printRung(rungs[0]) === printed
  } catch (error) {
    if (error instanceof LadderTextError) return false
    throw error
  }
}

/**
 * The text of a rung. A rung the text form cannot express, whose text the parser would not read back, or whose
 * rebuilt diagram would read back differently, comes back read-only with `stEquivalent(rung)` as its body.
 */
export function rungToText(rung: RungLadderState, context: RungTextContext, stEquivalent: () => string): RungText {
  const body = rungExpression(rung)
  if (body !== undefined) {
    const text: RungText = { kind: 'rung', id: rung.id, comment: rung.comment, body, at: NOWHERE }
    const printed = printRung(text)
    const rebuilt = parsesBack(printed) ? buildRungFromText(text, context, { typeChecks: false }) : undefined
    if (rebuilt?.ok) {
      const again = rungExpression(rebuilt.rung)
      if (again !== undefined && printRung({ ...text, body: again }) === printed) return text
    }
  }
  return { kind: 'readonly', id: rung.id, comment: rung.comment, st: stEquivalent(), at: NOWHERE }
}

/* ───────────────────────────── text → diagram ───────────────────────────── */

/** `typeChecks: false` skips the checks against declared types, for reading a diagram that already exists. */
export interface RungBuildOptions {
  typeChecks?: boolean
}

type PinType = BlockVariant['variables'][number]['type']

/** Whether a pin of this type can take a network: the rule the editor applies when an element is dropped on a pin. */
function takesNetwork(type: PinType): boolean {
  const value = type.value.toUpperCase()
  if (type.definition === 'base-type') return value === 'BOOL'
  return type.definition === 'generic-type' && (value === 'ANY' || value === 'ANY_BIT')
}

class Builder {
  readonly networks: LadderPinNetwork[] = []

  constructor(
    private readonly context: RungTextContext,
    private readonly typeChecks: boolean,
  ) {}

  series(series: SeriesExpr): SeriesParallel<Element> {
    return { kind: 'series', items: series.items.map((item) => this.expr(item)) }
  }

  private expr(expr: LadderExpr): SeriesParallel<Element> {
    switch (expr.kind) {
      case 'series':
        return this.series(expr)
      case 'parallel':
        return { kind: 'parallel', branches: expr.branches.map((branch) => this.series(branch)) }
      case 'contact': {
        const node = nodesBuilder.contact({ id: newGraphicalEditorNodeID('CONTACT'), ...ORIGIN, variant: expr.variant })
        return {
          kind: 'leaf',
          value: { ...node, selected: false, data: { ...node.data, variable: this.reference(expr.name) } },
        }
      }
      case 'coil': {
        const node = nodesBuilder.coil({ id: newGraphicalEditorNodeID('COIL'), ...ORIGIN, variant: expr.variant })
        return {
          kind: 'leaf',
          value: { ...node, selected: false, data: { ...node.data, variable: this.reference(expr.name) } },
        }
      }
      case 'block':
        return { kind: 'leaf', value: this.block(expr) }
    }
  }

  /** A declared variable, or the name as written: like the editor, an unknown name is left to the compiler. */
  private reference(name: string): PLCVariable | { name: string } {
    return findVariable(this.context.variables, name) ?? { name }
  }

  private block(expr: Extract<LadderExpr, { kind: 'block' }>): BlockNode<BlockVariant> {
    const found = this.context.resolveBlock(expr.type)
    if (!found)
      throw new LadderTextError(expr.at, `block type ${expr.type} is not defined in the project or its libraries`)
    const extensibleInputs = extensibleInputCount(expr.pins.map((pin) => pin.pin))
    const signature = withExtensibleInputCount(found, extensibleInputs)
    let instance: PLCVariable | undefined
    if (signature.type === 'function-block') {
      if (expr.instance === undefined) {
        throw new LadderTextError(
          expr.at,
          `${signature.name} is a function block: write Instance:${signature.name}(...)`,
        )
      }
      instance = findVariable(this.context.variables, expr.instance)
      const declared = instance?.type
      if (
        this.typeChecks &&
        declared !== undefined &&
        (declared.definition === 'array' || declared.value.toUpperCase() !== signature.name.toUpperCase())
      ) {
        throw new LadderTextError(
          expr.at,
          `${expr.instance} is declared as ${declared.value}, not ${signature.name}: use an instance of ${signature.name}`,
        )
      }
    } else if (expr.instance !== undefined) {
      throw new LadderTextError(expr.at, `${signature.name} is a function and takes no instance`)
    }
    const built = nodesBuilder.block({
      id: newGraphicalEditorNodeID('BLOCK'),
      ...ORIGIN,
      variant: signature,
      executionControl: expr.executionControl,
    })
    const connectedVariables: LadderBlockConnectedVariables = []
    const seen = new Set<string>()
    for (const pin of expr.pins) {
      const handles = pin.direction === 'input' ? built.data.inputHandles : built.data.outputHandles
      const main = handles[0]?.id
      const handle = handles.find((candidate) => (candidate.id ?? '').toUpperCase() === pin.pin.toUpperCase())
      const handleId = handle?.id ?? undefined
      if (handleId === undefined) {
        throw new LadderTextError(pin.at, `${signature.name} has no ${pin.direction} pin ${pin.pin}`)
      }
      if (handleId === main) {
        throw new LadderTextError(pin.at, `${handleId} is the pin the rung's power flows through and cannot be bound`)
      }
      if (seen.has(`${pin.direction}:${handleId}`)) throw new LadderTextError(pin.at, `pin ${handleId} is bound twice`)
      seen.add(`${pin.direction}:${handleId}`)
      if (pin.network !== undefined) {
        const pinClass = pin.direction === 'input' ? 'input' : 'output'
        const pinType = signature.variables.find(
          (variable) =>
            variable.name.toUpperCase() === handleId.toUpperCase() &&
            (variable.class === pinClass || variable.class === 'inOut'),
        )?.type
        if (this.typeChecks && pinType !== undefined && !takesNetwork(pinType)) {
          throw new LadderTextError(
            pin.at,
            `pin ${handleId} of ${signature.name} is ${pinType.value}, not BOOL: only a BOOL pin takes a network in { }; bind it to a variable${pin.direction === 'input' ? ' or a literal' : ''}`,
          )
        }
        const network: LadderPinNetwork = {
          blockId: built.id,
          handleId,
          direction: pin.direction,
          expr: { kind: 'wire' },
        }
        this.networks.push(network)
        network.expr = this.series(pin.network)
        continue
      }
      connectedVariables.push({ handleId, type: pin.direction, variable: this.pinValue(pin) })
    }
    return {
      ...built,
      selected: false,
      data: {
        ...built.data,
        variable: instance ?? { name: expr.instance ?? '' },
        connectedVariables,
      },
    }
  }

  private pinValue(pin: PinBinding): PLCVariable | { name: string } {
    const declared = findVariable(this.context.variables, pin.value)
    if (!declared && pin.direction === 'output' && getLiteralType(pin.value)) {
      throw new LadderTextError(pin.at, `output pin ${pin.pin} needs a variable, not ${pin.value}`)
    }
    return declared ?? { name: pin.value }
  }
}

export type RungBuildResult = { ok: true; rung: RungLadderState } | { ok: false; error: LadderTextError }

/** Builds the diagram a rung's text describes, laid out as the editor would draw it. */
export function buildRungFromText(
  text: Extract<RungText, { kind: 'rung' }>,
  context: RungTextContext,
  options: RungBuildOptions = {},
): RungBuildResult {
  try {
    const builder = new Builder(context, options.typeChecks ?? true)
    const expr = builder.series(text.body)
    return { ok: true, rung: buildLadderRung(text.id, text.comment, expr, context.labelSource, builder.networks) }
  } catch (error) {
    if (error instanceof LadderTextError) return { ok: false, error }
    throw error
  }
}

/** The expression with every block's pins in name order, so two spellings of one rung compare equal. */
function withSortedPins(expr: LadderExpr): LadderExpr {
  switch (expr.kind) {
    case 'series':
      return sortedSeries(expr)
    case 'parallel':
      return { ...expr, branches: expr.branches.map(sortedSeries) }
    case 'block': {
      const pins = expr.pins.map((pin) => (pin.network ? { ...pin, network: sortedSeries(pin.network) } : pin))
      const key = (pin: PinBinding): string => `${pin.direction}:${pin.pin.toUpperCase()}`
      return { ...expr, pins: pins.sort((x, y) => key(x).localeCompare(key(y))) }
    }
    default:
      return expr
  }
}

const sortedSeries = (series: SeriesExpr): SeriesExpr => ({ ...series, items: series.items.map(withSortedPins) })

/** A rung body without what the diagram does not keep: the order pins were written in and the case of names. */
const canonicalBody = (body: SeriesExpr): string =>
  printRung({ kind: 'rung', id: 'r', comment: '', body: sortedSeries(body), at: NOWHERE }).toUpperCase()

/**
 * Builds the diagram of a written rung and reads it back: a rung that would come back read-only, or as other text
 * than the one written, is refused at the position of the rung.
 */
export function buildWrittenRung(text: Extract<RungText, { kind: 'rung' }>, context: RungTextContext): RungBuildResult {
  const built = buildRungFromText(text, context)
  if (!built.ok) return built
  const back = rungToText(built.rung, context, () => '')
  if (back.kind === 'rung' && canonicalBody(back.body) === canonicalBody(text.body)) return built
  const outcome =
    back.kind === 'rung'
      ? `it reads back as: ${printRung(back).split('\n').slice(1).join(' ').trim()}`
      : 'its diagram reads back as a read-only rung'
  return {
    ok: false,
    error: new LadderTextError(text.at, `rung ${text.id} cannot be drawn as written: ${outcome}`),
  }
}
