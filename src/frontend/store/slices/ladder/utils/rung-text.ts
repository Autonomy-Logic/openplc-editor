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

/**
 * The text of a rung. A rung the text form cannot express, or whose rebuilt diagram would read back differently,
 * comes back read-only with `stEquivalent(rung)` as its body.
 */
export function rungToText(rung: RungLadderState, context: RungTextContext, stEquivalent: () => string): RungText {
  const body = rungExpression(rung)
  if (body !== undefined) {
    const text: RungText = { kind: 'rung', id: rung.id, comment: rung.comment, body, at: NOWHERE }
    const rebuilt = buildRungFromText(text, context)
    if (rebuilt.ok) {
      const again = rungExpression(rebuilt.rung)
      if (again !== undefined && printRung({ ...text, body: again }) === printRung(text)) return text
    }
  }
  return { kind: 'readonly', id: rung.id, comment: rung.comment, st: stEquivalent(), at: NOWHERE }
}

/* ───────────────────────────── text → diagram ───────────────────────────── */

class Builder {
  readonly networks: LadderPinNetwork[] = []

  constructor(private readonly context: RungTextContext) {}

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

/** Builds the diagram a rung's text describes, laid out as the editor would draw it. */
export function buildRungFromText(
  text: Extract<RungText, { kind: 'rung' }>,
  context: RungTextContext,
): { ok: true; rung: RungLadderState } | { ok: false; error: LadderTextError } {
  try {
    const builder = new Builder(context)
    const expr = builder.series(text.body)
    return { ok: true, rung: buildLadderRung(text.id, text.comment, expr, context.labelSource, builder.networks) }
  } catch (error) {
    if (error instanceof LadderTextError) return { ok: false, error }
    throw error
  }
}
