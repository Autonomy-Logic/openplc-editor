import type { Node } from '@xyflow/react'

import type { FBDRungState } from '../../../../middleware/shared/ports/types'
import { ldSinkOrder } from '../../../../middleware/shared/utils/ladder-layout'
import type { OpenPLCStore } from '../../../store'
import {
  alignBoxes,
  boxAnchor,
  COMMENT_FAR,
  COMMENT_GAP,
  FBD_GRID,
  INPUT_GAP,
  isBox,
  isOnGrid,
  movedTo,
  movesBetween,
  NEAR_MISS,
  newOverlap,
  type NodeMove,
  overlappingPairs,
  type Pin,
  pinsOf,
  type Point,
  rectDistance,
  rectOf,
  ROW_GAP,
  sizeOf,
  snap,
  snapDown,
  snappedNodes,
  snapUp,
  unitPoint,
  units,
  type Wire,
  WIRE_GAP,
  wiresOf,
} from '../../../store/slices/fbd/utils/fbd-layout'
import { fbdTextIds } from '../../../store/slices/fbd/utils/fbd-text'
import { applyPouText } from '../../save-actions'
import type { ApplyResult } from '../apply-code-text'
import { diagramFileOf } from '../diagram-file'
import { fbdRungOf } from '../fbd-file'
import type { AgentOverlay } from '../overlay'
import { parseArgs } from './args'
import { checkCancelled, isCancelled, refusedOnceCancelled, STOPPED_OUTPUT } from './cancel'
import { built, refuse } from './command-kit'
import type { CommandOutput } from './test-command'

export const POU_LAYOUT_HELP = [
  'openplc pou geometry <pou> [@id ...] (FBD: position and size of every element, in grid units; with ids, also its right edge, its bottom and where the wire of each pin attaches)',
  'openplc pou check <pou> (FBD layout report: overlapping elements, boxes just off the line of their pin, elements off the grid, comments far from the logic, and every wire with its length, longest first; exit 1 on an overlap or a box off its line)',
  'openplc pou align <pou> [@id ...] (FBD: puts variable boxes and connectors level with the pin they are wired to, at the standard gap; with no id, every one of them that keeps the order the elements run in)',
  'openplc pou move <pou> @id ... --to x,y | --by dx,dy | --right-of @id[.PIN] | --left-of @id[.PIN] | --below @id | --above @id (FBD, grid units: several ids move together, the first one to the place named; --above puts a comment right above the element, left edges level)',
  'openplc pou move <pou> --shift-right-of <column> --by <n> | --shift-below <row> --by <n> (FBD: makes room by moving every element at or beyond the column or row)',
]

export const POU_LAYOUT_VERBS: readonly string[] = ['geometry', 'check', 'align', 'move']

const HELP_OF: Record<string, string[]> = {
  geometry: [POU_LAYOUT_HELP[0]],
  check: [POU_LAYOUT_HELP[1]],
  align: [POU_LAYOUT_HELP[2]],
  move: [POU_LAYOUT_HELP[3], POU_LAYOUT_HELP[4]],
}

class Refusal extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message)
  }
}

const wrongUse = (verb: string, message?: string): Refusal =>
  new Refusal(`${message ? `${message}\n` : ''}usage: ${(HELP_OF[verb] ?? []).join('\n       ')}`, 2)

interface Diagram {
  pou: string
  pouType: string
  rung: FBDRungState
  /** The text id of each node, by node id. */
  ids: Map<string, string>
}

function openDiagram(store: OpenPLCStore, name: string): Diagram {
  const pous = store.getState().project.data.pous
  const pou = pous.find((each) => each.name.toUpperCase() === name.toUpperCase())
  if (!pou) throw new Refusal(`no POU named ${name}; POUs: ${pous.map((each) => each.name).join(', ')}`)
  if (pou.body.language !== 'fbd') {
    throw new Refusal(`${pou.name} is written in ${pou.body.language}: only an FBD POU has element positions`)
  }
  const rung = fbdRungOf(pou.body.value)
  return { pou: pou.name, pouType: pou.pouType, rung, ids: fbdTextIds(rung.nodes) }
}

const text = (value: unknown, key: string): string => {
  const found: unknown = typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined
  return typeof found === 'string' ? found : ''
}

const KEYWORD: Record<string, string | undefined> = {
  'input-variable': 'IN',
  'output-variable': 'OUT',
  'inout-variable': 'INOUT',
  connector: 'CONNECTOR',
  continuation: 'CONTINUATION',
  comment: 'COMMENT',
}

/** What an element is, as its line of the text form starts. */
function labelOf(node: Node): string {
  const name = text(node.data.variable, 'name')
  if (node.type === 'block') {
    const type = text(node.data.variant, 'name')
    return text(node.data.variant, 'type') === 'function-block' ? `${name}:${type}` : type
  }
  const keyword = KEYWORD[node.type ?? ''] ?? node.type ?? 'element'
  return node.type === 'comment' || name === '' ? keyword : `${keyword} ${name}`
}

const idOf = (diagram: Diagram, node: Node): string => `@${diagram.ids.get(node.id) ?? node.id}`
const named = (diagram: Diagram, node: Node): string => `${idOf(diagram, node)} ${labelOf(node)}`
const sizeText = (node: Node): string => `${units(sizeOf(node).width)} x ${units(sizeOf(node).height)}`
const placed = (diagram: Diagram, node: Node): string =>
  `${named(diagram, node)} at ${unitPoint(node.position)} (size ${sizeText(node)})`

const ID_ARGUMENT = /^@?([A-Za-z_][A-Za-z0-9_]*)$/
const PIN_ARGUMENT = /^@?([A-Za-z_][A-Za-z0-9_]*)(?:\.(.+))?$/

function nodeNamed(diagram: Diagram, nodes: readonly Node[], id: string): Node {
  const wanted = id.toLowerCase()
  const found = nodes.find((node) => (diagram.ids.get(node.id) ?? node.id).toLowerCase() === wanted)
  if (found) return found
  const known = nodes.map((node) => idOf(diagram, node))
  const list = known.length > 40 ? `${known.slice(0, 40).join(', ')}, ...` : known.join(', ')
  throw new Refusal(`no element @${id} in ${diagram.pou}; elements: ${list || '(none)'}`)
}

function nodesNamed(diagram: Diagram, nodes: readonly Node[], verb: string, tokens: readonly string[]): Node[] {
  const found = tokens.map((token) => {
    const match = ID_ARGUMENT.exec(token)
    if (!match) throw wrongUse(verb, `'${token}' is not an element id: write @id`)
    return nodeNamed(diagram, nodes, match[1])
  })
  const twice = found.find((node, index) => found.indexOf(node) !== index)
  if (twice) throw wrongUse(verb, `${idOf(diagram, twice)} is named twice`)
  return found
}

const pad = (rows: string[][]): string[] => {
  const widths = rows.reduce<number[]>(
    (max, row) => row.map((cell, index) => Math.max(max[index] ?? 0, cell.length)),
    [],
  )
  return rows.map((row) =>
    row
      .map((cell, index) => (index === row.length - 1 ? cell : cell.padEnd(widths[index] + 3)))
      .join('')
      .trimEnd(),
  )
}

const endName = (diagram: Diagram, node: Node, pin: Pin): string => {
  if (node.type === 'block') return `${idOf(diagram, node)}.${pin.id}`
  const name = text(node.data.variable, 'name')
  return name === '' ? idOf(diagram, node) : `${idOf(diagram, node)}(${name})`
}

/* ───────────────────────────── geometry ───────────────────────────── */

function geometry(diagram: Diagram, tokens: readonly string[]): string {
  const { nodes } = diagram.rung
  const wires = wiresOf(diagram.rung)
  if (tokens.length === 0) {
    const wiredTo = (node: Node): string => {
      if (!isBox(node)) return ''
      const anchor = boxAnchor(node, wires)
      if (!anchor.ok) return ''
      return anchor.side === 'feeds'
        ? `-> ${endName(diagram, anchor.wire.target, anchor.wire.targetPin)}`
        : `<- ${endName(diagram, anchor.wire.source, anchor.wire.sourcePin)}`
    }
    const rows = nodes.map((node) => [
      idOf(diagram, node),
      labelOf(node),
      `at ${unitPoint(node.position)}`,
      `size ${sizeText(node)}`,
      wiredTo(node),
    ])
    const head = `FBD ${diagram.pou}: ${nodes.length} elements, in grid units (1 unit = 16 px), position = top-left corner`
    return [head, ...pad(rows)].join('\n')
  }
  const pins = (label: string, list: readonly Pin[]): string[] =>
    list.length === 0
      ? []
      : [`  ${label.padEnd(10)}${pad([list.flatMap((pin) => [pin.id, `at ${unitPoint(pin)}`])])[0]}`]
  return nodesNamed(diagram, nodes, 'geometry', tokens)
    .flatMap((node) => {
      const rect = rectOf(node)
      const head = [
        idOf(diagram, node),
        labelOf(node),
        `at ${unitPoint(node.position)}`,
        `size ${sizeText(node)}`,
        `right ${units(rect.right)}`,
        `bottom ${units(rect.bottom)}`,
      ].join('   ')
      const { inputs, outputs } = pinsOf(node)
      return [head, ...pins('inputs', inputs), ...pins('outputs', outputs)]
    })
    .join('\n')
}

/* ───────────────────────────── check ───────────────────────────── */

function check(diagram: Diagram): CommandOutput {
  const { nodes } = diagram.rung
  const wires = wiresOf(diagram.rung)
  const lines = [`FBD ${diagram.pou}: ${nodes.length} elements, ${wires.length} wires, in grid units (1 unit = 16 px)`]

  const overlaps = overlappingPairs(nodes)
  lines.push(overlaps.length === 0 ? 'overlapping elements: none' : `overlapping elements (${overlaps.length}):`)
  for (const [first, second] of overlaps) lines.push(`  ${placed(diagram, first)} overlaps ${placed(diagram, second)}`)
  if (overlaps.length > 0) lines.push(`  fix: openplc pou move ${diagram.pou} @id ...`)

  const offLine = nodes.flatMap((node): string[] => {
    if (!isBox(node)) return []
    const anchor = boxAnchor(node, wires)
    if (!anchor.ok) return []
    const { sourcePin, targetPin, source, target } = anchor.wire
    const offset = anchor.side === 'feeds' ? sourcePin.y - targetPin.y : targetPin.y - sourcePin.y
    if (offset === 0 || Math.abs(offset) >= NEAR_MISS) return []
    const pin = anchor.side === 'feeds' ? endName(diagram, target, targetPin) : endName(diagram, source, sourcePin)
    return [
      `  ${named(diagram, node)} is ${units(Math.abs(offset))} ${offset > 0 ? 'below' : 'above'} the line of ${pin}`,
    ]
  })
  lines.push(
    offLine.length === 0
      ? 'boxes off the line of their pin: none'
      : `boxes off the line of their pin (${offLine.length}):`,
    ...offLine,
  )
  if (offLine.length > 0) lines.push(`  fix: openplc pou align ${diagram.pou}`)

  const offGrid = nodes.filter((node) => !isOnGrid(node))
  lines.push(offGrid.length === 0 ? 'elements off the grid: none' : `elements off the grid (${offGrid.length}):`)
  for (const node of offGrid) lines.push(`  ${named(diagram, node)} at ${unitPoint(node.position)}`)
  if (offGrid.length > 0) lines.push('  any change to the diagram puts every element on the grid')

  const logic = nodes.filter((node) => node.type !== 'comment')
  const far = nodes.flatMap((node): string[] => {
    if (node.type !== 'comment' || logic.length === 0) return []
    const rect = rectOf(node)
    const nearest = logic.reduce((best, other) =>
      rectDistance(rect, rectOf(other)) < rectDistance(rect, rectOf(best)) ? other : best,
    )
    const distance = rectDistance(rect, rectOf(nearest))
    if (distance <= COMMENT_FAR) return []
    return [
      `  ${named(diagram, node)} at ${unitPoint(node.position)} is ${units(distance)} from its nearest element, ${placed(diagram, nearest)}`,
    ]
  })
  if (far.length > 0) {
    lines.push(
      `comments far from the logic (${far.length}, information only):`,
      ...far,
      `  fix: openplc pou move ${diagram.pou} @comment --above @id (the element it describes)`,
    )
  }

  const measured = wires
    .map((wire) => {
      const across = wire.targetPin.x - wire.sourcePin.x
      const down = wire.targetPin.y - wire.sourcePin.y
      return { wire, across, down, length: Math.abs(across) + Math.abs(down) }
    })
    .sort((a, b) => b.length - a.length)
  if (measured.length > 0) {
    lines.push(
      'wires, longest first (across: from the output right to the input, negative runs back; down: negative is up):',
    )
    const rows = measured.map(({ wire, across, down, length }) => [
      `${endName(diagram, wire.source, wire.sourcePin)} -> ${endName(diagram, wire.target, wire.targetPin)}`,
      `across ${units(across)}`,
      `down ${units(down)}`,
      `length ${units(length)}`,
    ])
    lines.push(...pad(rows).map((row) => `  ${row}`))
  }
  const problems = [
    ...(overlaps.length > 0 ? [`${overlaps.length} overlapping`] : []),
    ...(offLine.length > 0 ? [`${offLine.length} off the line of their pin`] : []),
  ]
  lines.push(problems.length === 0 ? 'result: no layout problem' : `result: ${problems.join(', ')}`)
  return { stdout: `${lines.join('\n')}\n`, stderr: '', exitCode: problems.length === 0 ? 0 : 1 }
}

/* ───────────────────────────── move and align ───────────────────────────── */

interface Plan {
  nodes: Node[]
  moves: NodeMove[]
  notes: string[]
}

const WHOLE = /^-?\d+$/
const PAIR = /^(-?\d+),(-?\d+)$/

function pairOf(verb: string, flag: string, value: string): Point {
  const match = PAIR.exec(value)
  if (!match) throw wrongUse(verb, `--${flag} takes two whole numbers of grid units as x,y, not '${value}'`)
  return { x: Number(match[1]) * FBD_GRID, y: Number(match[2]) * FBD_GRID }
}

function wholeOf(verb: string, flag: string, value: string): number {
  if (!WHOLE.test(value)) throw wrongUse(verb, `--${flag} takes a whole number of grid units, not '${value}'`)
  return Number(value) * FBD_GRID
}

const pinOf = (pins: readonly Pin[], name: string): Pin | undefined =>
  pins.find((pin) => pin.id.toUpperCase() === name.toUpperCase())

/** Where `moved` goes to stand beside `anchor`, its own connecting pin level with the pin named or wired. */
function beside(
  diagram: Diagram,
  wires: readonly Wire[],
  moved: Node,
  anchor: Node,
  pinName: string | undefined,
  side: 'right-of' | 'left-of',
): Point {
  const right = side === 'right-of'
  const anchorPins = right ? pinsOf(anchor).outputs : pinsOf(anchor).inputs
  const between = wires.filter((wire) =>
    right
      ? wire.source.id === anchor.id && wire.target.id === moved.id
      : wire.target.id === anchor.id && wire.source.id === moved.id,
  )
  const ofAnchor = (wire: Wire): Pin => (right ? wire.sourcePin : wire.targetPin)
  const ofMoved = (wire: Wire): Pin => (right ? wire.targetPin : wire.sourcePin)
  let pin: Pin | undefined
  if (pinName !== undefined) {
    pin = pinOf(anchorPins, pinName)
    if (!pin) {
      const kind = right ? 'output' : 'input'
      const list = anchorPins.map((each) => each.id).join(', ') || 'none'
      throw new Refusal(`${named(diagram, anchor)} has no ${kind} pin ${pinName} (${kind}s: ${list})`)
    }
  } else {
    pin = between[0] ? ofAnchor(between[0]) : anchorPins[0]
  }
  const wire = between.find((each) => ofAnchor(each).id === pin?.id)
  const own = wire ? ofMoved(wire) : right ? pinsOf(moved).inputs[0] : pinsOf(moved).outputs[0]
  const x = right
    ? snapUp(rectOf(anchor).right + WIRE_GAP)
    : snapDown(anchor.position.x - INPUT_GAP - sizeOf(moved).width)
  const y = pin && own ? snap(pin.y - (own.y - moved.position.y)) : anchor.position.y
  return { x, y }
}

const RELATIVE = ['right-of', 'left-of', 'below', 'above'] as const
const MOVE_FLAGS: readonly string[] = ['to', 'by', ...RELATIVE, 'shift-right-of', 'shift-below']

function planMove(diagram: Diagram, argv: readonly string[]): Plan {
  const { positional, flags } = parseArgs(argv)
  const unknown = Object.keys(flags).find((flag) => !MOVE_FLAGS.includes(flag))
  if (unknown) throw wrongUse('move', `unknown option --${unknown}`)
  const value = (flag: string): string | undefined => flags[flag]
  const before = diagram.rung.nodes
  const nodes = snappedNodes(before)
  const shiftFlag = (['shift-right-of', 'shift-below'] as const).find((flag) => value(flag) !== undefined)
  const by = value('by')
  let chosen: Node[]
  let delta: Point

  if (shiftFlag) {
    const others = MOVE_FLAGS.filter((flag) => flag !== shiftFlag && flag !== 'by' && value(flag) !== undefined)
    if (positional.length > 0 || others.length > 0 || by === undefined) {
      throw wrongUse('move', `--${shiftFlag} takes --by <n> and no element id`)
    }
    const line = wholeOf('move', shiftFlag, value(shiftFlag) ?? '')
    const amount = wholeOf('move', 'by', by)
    chosen = nodes.filter((node) => (shiftFlag === 'shift-right-of' ? node.position.x : node.position.y) >= line)
    delta = shiftFlag === 'shift-right-of' ? { x: amount, y: 0 } : { x: 0, y: amount }
  } else {
    const given = MOVE_FLAGS.filter((flag) => value(flag) !== undefined)
    if (positional.length === 0) throw wrongUse('move', 'name the elements to move')
    if (given.length !== 1)
      throw wrongUse('move', 'give exactly one of --to, --by, --right-of, --left-of, --below, --above')
    chosen = nodesNamed(diagram, nodes, 'move', positional)
    const [flag] = given
    const raw = value(flag) ?? ''
    const [first] = chosen
    if (flag === 'by') {
      delta = pairOf('move', flag, raw)
    } else {
      let target: Point
      if (flag === 'to') {
        target = pairOf('move', flag, raw)
      } else {
        const match = PIN_ARGUMENT.exec(raw)
        if (!match) throw wrongUse('move', `--${flag} takes an element: @id${flag.endsWith('-of') ? '[.PIN]' : ''}`)
        const anchor = nodeNamed(diagram, nodes, match[1])
        if (chosen.includes(anchor)) throw wrongUse('move', `${idOf(diagram, anchor)} cannot be moved beside itself`)
        const pinName: string | undefined = match[2]
        if (flag === 'right-of' || flag === 'left-of') {
          target = beside(diagram, wiresOf({ nodes, edges: diagram.rung.edges }), first, anchor, pinName, flag)
        } else {
          if (pinName !== undefined) throw wrongUse('move', `--${flag} takes an element, not a pin`)
          const rect = rectOf(anchor)
          const gap = first.type === 'comment' ? COMMENT_GAP : ROW_GAP
          const y = flag === 'below' ? snapUp(rect.bottom + gap) : snapDown(rect.top - gap - sizeOf(first).height)
          target = { x: anchor.position.x, y }
        }
      }
      delta = { x: target.x - first.position.x, y: target.y - first.position.y }
    }
  }

  const ids = new Set(chosen.map((node) => node.id))
  const after = nodes.map((node) =>
    ids.has(node.id) ? movedTo(node, { x: node.position.x + delta.x, y: node.position.y + delta.y }) : node,
  )
  return { nodes: after, moves: movesBetween(before, after), notes: [] }
}

function planAlign(diagram: Diagram, tokens: readonly string[]): Plan {
  const flag = tokens.find((token) => token.startsWith('--'))
  if (flag) throw wrongUse('align', `unknown option ${flag}`)
  const chosen = nodesNamed(diagram, diagram.rung.nodes, 'align', tokens)
  const wrong = chosen.find((node) => !isBox(node))
  if (wrong) {
    throw new Refusal(
      `${named(diagram, wrong)} is not a variable box or a connector: place it with openplc pou move ${diagram.pou} ${idOf(diagram, wrong)} ...`,
    )
  }
  const result = alignBoxes(diagram.rung, tokens.length > 0 ? new Set(chosen.map((node) => node.id)) : undefined)
  const byId = new Map(diagram.rung.nodes.map((node) => [node.id, node]))
  const notes = result.skipped.flatMap(({ id, reason, order }) => {
    const node = byId.get(id)
    if (!node) return []
    const how = order
      ? `elements with no ORDER run by position; to put it there all the same: openplc pou align ${diagram.pou} ${idOf(diagram, node)}`
      : `place it with openplc pou move ${diagram.pou} ${idOf(diagram, node)} ...`
    return [`skipped ${named(diagram, node)}: ${reason} (${how})`]
  })
  return { nodes: result.nodes, moves: result.moves, notes }
}

/** Refuses a plan that makes two elements overlap that did not before. */
function checked(diagram: Diagram, plan: Plan): Plan {
  const pair = newOverlap(plan.nodes, new Set(plan.moves.map((move) => move.id)), diagram.rung.nodes)
  if (!pair) return plan
  throw new Refusal(`${placed(diagram, pair[0])} would overlap ${placed(diagram, pair[1])}: nothing was moved`)
}

const sinkOrder = (diagram: Diagram, nodes: readonly Node[]): string[] => {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  return ldSinkOrder([{ nodes: [...nodes] }]).flatMap((id) => {
    const node = byId.get(id)
    return node ? [idOf(diagram, node)] : []
  })
}

function applyRung(store: OpenPLCStore, diagram: Diagram, nodes: Node[]): ApplyResult {
  const file = diagramFileOf(store, diagram.pou)
  if (!file || file.language !== 'fbd') return refuse(`POU ${diagram.pou} has no FBD file`)
  const body = typeof file.body === 'object' && file.body !== null ? file.body : {}
  const content = file.withBody({ ...body, rung: { ...diagram.rung, nodes } })
  return applyPouText(store, diagram.pou, content).success
    ? { ok: true }
    : refuse(`POU ${diagram.pou} could not be applied`)
}

const output = (stdout: string): CommandOutput => ({ stdout: `${stdout}\n`, stderr: '', exitCode: 0 })

/**
 * Runs `openplc pou geometry|check|align|move`: the layout of an FBD POU in grid units. `align` and `move` change the
 * pending project, as one change the user reviews; the others only read it.
 */
export async function runPouLayoutCommand(
  overlay: AgentOverlay,
  sync: () => Promise<void>,
  verb: string,
  argv: readonly string[],
  signal?: AbortSignal,
): Promise<CommandOutput> {
  try {
    const [name, ...rest] = argv
    if (name === undefined || name.startsWith('--')) throw wrongUse(verb)
    const shadow = await overlay.shadowStore()
    checkCancelled(signal)
    const diagram = openDiagram(shadow, name)
    if (verb === 'geometry') return output(geometry(diagram, rest))
    if (verb === 'check') {
      if (rest.length > 0) throw wrongUse(verb)
      return check(diagram)
    }
    const planFor = (from: Diagram): Plan =>
      checked(from, verb === 'move' ? planMove(from, rest) : planAlign(from, rest))
    const plan = planFor(diagram)
    const byId = new Map(plan.nodes.map((node) => [node.id, node]))
    const lines = plan.moves.flatMap(({ id, from, to }) => {
      const node = byId.get(id)
      return node ? [`${named(diagram, node)}: ${unitPoint(from)} -> ${unitPoint(to)}`] : []
    })
    lines.push(...plan.notes)
    if (plan.moves.length === 0) {
      return output([...lines, verb === 'align' ? 'every box is already in place' : 'nothing moved'].join('\n'))
    }
    const order = sinkOrder(diagram, plan.nodes)
    if (order.join(' ') !== sinkOrder(diagram, diagram.rung.nodes).join(' ')) {
      lines.push(
        `note: elements with no ORDER run by position, and they now run in another order: ${order.join(', ')} (check with openplc pou st ${diagram.pou})`,
      )
    }
    const count = `${plan.moves.length} element${plan.moves.length === 1 ? '' : 's'}`
    const summary = `${verb === 'align' ? 'Align' : 'Move'} ${count} in FBD ${diagram.pou}`
    const command = built(summary, (store) => {
      try {
        const current = openDiagram(store, diagram.pou)
        return applyRung(store, current, planFor(current).nodes)
      } catch (error) {
        if (error instanceof Refusal) return refuse(error.message)
        throw error
      }
    })
    if (!command.ok) throw new Refusal(command.usage, 2)
    const group = {
      key: `fbd-layout:${diagram.pou.toLowerCase()}`,
      summary: (commands: number) => `Change the layout of FBD ${diagram.pou} (${commands} steps)`,
    }
    const applied = await overlay.runCommand(refusedOnceCancelled({ ...command.command, group }, signal))
    if (!applied.ok) throw new Refusal(applied.reason)
    await sync()
    return output([...lines, `${summary} (pending review)`].join('\n'))
  } catch (error) {
    if (isCancelled(error)) return STOPPED_OUTPUT
    if (error instanceof Refusal) {
      return { stdout: '', stderr: `openplc pou ${verb}: ${error.message}\n`, exitCode: error.exitCode }
    }
    return {
      stdout: '',
      stderr: `openplc pou ${verb}: ${error instanceof Error ? error.message : String(error)}\n`,
      exitCode: 1,
    }
  }
}
