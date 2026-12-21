/** SFC chart layout: pure function from the chart tree to positions. */

import {
  SFC_TIMED_QUALIFIERS,
  type SfcAction,
  type SfcChart,
  type SfcElement,
  type SfcPlacement,
  type SfcSequence,
  type SfcSequenceRef,
  type SfcStep,
  type SfcTransition,
} from './model'

/** Sizes of the SFC drawing in px. */
export const SFC_STYLE = {
  stepW: 110,
  stepH: 36,
  gap: 28,
  transH: 10,
  transHalf: 20,
  jumpH: 18,
  actionRowH: 20,
  qualifierMinW: 44,
  actionTextMinW: 110,
  textPad: 14,
  actionGap: 28,
  charW: 7.25,
  smallCharW: 6.35,
  stub: 18,
  lineGapX: 44,
  railGap: 4,
  pad: 56,
} as const

export type SfcNodeLayout = {
  element: Exclude<SfcElement, { kind: 'branch' }>
  /** The vertical axis the element sits on. */
  x: number
  y: number
  h: number
  left: number
  right: number
}

export type SfcWire = { x1: number; y1: number; x2: number; y2: number }
export type SfcRail = { branchId: string; x1: number; x2: number; y: number; double: boolean; top: boolean }
export type SfcPoint = { x: number; y: number }

export type SfcLayout = {
  width: number
  height: number
  nodes: SfcNodeLayout[]
  wires: SfcWire[]
  rails: SfcRail[]
  /** Insert positions between elements, by `gapKey`. */
  gaps: Map<string, SfcPoint>
  /** The end of each sequence, by `sequenceKey`. */
  ends: Map<string, SfcPoint>
  /** Where a new line of a branch is added, by branch id. */
  branchAdds: Map<string, SfcPoint>
  /** Bounding box of each branch, by branch id. */
  branches: Map<string, { x: number; y: number; w: number; h: number }>
}

export const sequenceKey = (ref: SfcSequenceRef): string => `${ref.branchId ?? 'main'}|${ref.line}`
export const gapKey = (ref: SfcSequenceRef, index: number): string => `${sequenceKey(ref)}|${index}`

type Measure = { left: number; right: number; h: number }

/** Extra room a layout keeps: `transitionExtra` px to the right of a transition's text (debug value badges). */
export type SfcLayoutOptions = { transitionExtra?: (transition: SfcTransition) => number }

const S = SFC_STYLE

const ACTION_PLACEHOLDER = { variable: 'variable?', inline: 'code?', block: 'action block?' } as const

/** The text an action row shows: its variable, code or block name, or what is missing. */
export const actionText = (action: SfcAction): string => action.text.trim() || ACTION_PLACEHOLDER[action.type]

export const qualifierText = (action: SfcAction): string =>
  SFC_TIMED_QUALIFIERS.includes(action.qualifier) ? `${action.qualifier} ${action.time || 'T#?'}` : action.qualifier

export const transitionText = (transition: SfcTransition): string =>
  transition.condition.trim() || (transition.type === 'block' ? 'transition block?' : 'condition?')

/** Width of a step box: the default, or wider for a long name. */
export const stepWidth = (element: SfcStep): number =>
  Math.max(S.stepW, Math.ceil(element.name.length * S.charW) + 2 * S.textPad)

/** Widths of the two columns of a step's action list, sized by its longest qualifier and text. */
export function actionColumns(step: SfcStep): { qualifierW: number; textW: number } {
  const longest = (texts: string[]) => Math.max(0, ...texts.map((text) => text.length))
  return {
    qualifierW: Math.max(S.qualifierMinW, Math.ceil(longest(step.actions.map(qualifierText)) * S.charW) + S.textPad),
    textW: Math.max(S.actionTextMinW, Math.ceil(longest(step.actions.map(actionText)) * S.charW) + S.textPad),
  }
}

/** Distance between the axes of the first and the last line of a branch. */
const branchSpan = (lines: Measure[]): number =>
  lines.reduce((sum, line, index) => (index === 0 ? 0 : sum + lines[index - 1].right + S.lineGapX + line.left), 0)

function measureElement(element: SfcElement, options: SfcLayoutOptions): Measure {
  switch (element.kind) {
    case 'step': {
      const actions = element.actions.length
      const half = stepWidth(element) / 2
      const columns = actionColumns(element)
      return {
        left: half,
        right: half + (actions ? S.actionGap + columns.qualifierW + columns.textW : 0),
        h: Math.max(S.stepH, actions * S.actionRowH),
      }
    }
    case 'transition':
      return {
        left: S.transHalf,
        right:
          S.transHalf +
          12 +
          Math.max(4, transitionText(element).length) * S.charW +
          (options.transitionExtra?.(element) ?? 0),
        h: S.transH,
      }
    case 'jump':
      return { left: 8, right: 20 + Math.max(4, element.target.length) * S.charW, h: S.jumpH }
    case 'branch': {
      const lines = element.lines.map((line) => measureSequence(line, options))
      const rail = element.mode === 'parallel' ? S.railGap : 0
      const inner = Math.max(...lines.map((line) => line.h))
      const half = branchSpan(lines) / 2
      return {
        left: half + lines[0].left,
        right: half + lines[lines.length - 1].right + 36,
        h: rail + S.stub + inner + S.stub + rail,
      }
    }
    default: {
      const exhaustive: never = element
      return exhaustive
    }
  }
}

function measureSequence(sequence: SfcSequence, options: SfcLayoutOptions): Measure {
  const parts = sequence.map((element) => measureElement(element, options))
  return {
    left: Math.max(0, ...parts.map((part) => part.left)),
    right: Math.max(0, ...parts.map((part) => part.right)),
    h: parts.reduce((sum, part) => sum + part.h, 0) + S.gap * Math.max(0, parts.length - 1),
  }
}

/** Lays the chart out, with the main sequence's axis `pad + left` from the origin. */
export function layoutChart(chart: SfcChart, options: SfcLayoutOptions = {}): SfcLayout {
  const layout: SfcLayout = {
    width: 0,
    height: 0,
    nodes: [],
    wires: [],
    rails: [],
    gaps: new Map(),
    ends: new Map(),
    branchAdds: new Map(),
    branches: new Map(),
  }

  const placeSequence = (sequence: SfcSequence, ref: SfcSequenceRef, axis: number, top: number, lead: number) => {
    let y = top
    layout.gaps.set(gapKey(ref, 0), { x: axis, y: top - lead / 2 })
    sequence.forEach((element, index) => {
      const size = measureElement(element, options)
      if (index > 0) {
        layout.wires.push({ x1: axis, y1: y, x2: axis, y2: y + S.gap })
        layout.gaps.set(gapKey(ref, index), { x: axis, y: y + S.gap / 2 })
        y += S.gap
      }
      placeElement(element, axis, y, size)
      y += size.h
    })
    return y
  }

  const placeElement = (element: SfcElement, axis: number, y: number, size: Measure) => {
    if (element.kind !== 'branch') {
      layout.nodes.push({ element, x: axis, y, h: size.h, left: size.left, right: size.right })
      return
    }
    const parallel = element.mode === 'parallel'
    const rail = parallel ? S.railGap : 0
    const lines = element.lines.map((line) => measureSequence(line, options))
    const inner = Math.max(...lines.map((line) => line.h))
    const lineTop = y + rail + S.stub
    const bottomRail = lineTop + inner + S.stub

    // Lines centred on the branch axis.
    const firstAxis = axis - branchSpan(lines) / 2
    let lineAxis = firstAxis
    let lastAxis = firstAxis
    let joinFrom = axis
    let joinTo = axis
    element.lines.forEach((line, index) => {
      if (index > 0) lineAxis += lines[index - 1].right + S.lineGapX + lines[index].left
      lastAxis = lineAxis
      const ref = { branchId: element.id, line: index }
      layout.wires.push({ x1: lineAxis, y1: y + rail, x2: lineAxis, y2: lineTop })
      const end = placeSequence(line, ref, lineAxis, lineTop, S.stub)
      const endsInJump = line[line.length - 1]?.kind === 'jump'
      if (!endsInJump) {
        layout.wires.push({ x1: lineAxis, y1: end, x2: lineAxis, y2: bottomRail })
        joinFrom = Math.min(joinFrom, lineAxis)
        joinTo = Math.max(joinTo, lineAxis)
      }
      layout.ends.set(sequenceKey(ref), { x: lineAxis, y: end + S.stub / 2 })
      layout.gaps.set(gapKey(ref, line.length), { x: lineAxis, y: end + S.stub / 2 })
    })

    layout.rails.push({ branchId: element.id, x1: firstAxis, x2: lastAxis, y, double: parallel, top: true })
    layout.rails.push({ branchId: element.id, x1: joinFrom, x2: joinTo, y: bottomRail, double: parallel, top: false })
    layout.branchAdds.set(element.id, { x: lastAxis + lines[lines.length - 1].right + 18, y: y + rail / 2 })
    layout.branches.set(element.id, { x: axis - size.left, y, w: size.left + size.right, h: size.h })
  }

  const main = measureSequence(chart.sequence, options)
  const axis = S.pad + main.left
  const mainRef = { branchId: null, line: 0 }
  const end = placeSequence(chart.sequence, mainRef, axis, S.pad, S.gap)
  layout.ends.set(sequenceKey(mainRef), { x: axis, y: end + S.gap / 2 })
  layout.gaps.set(gapKey(mainRef, chart.sequence.length), { x: axis, y: end + S.gap / 2 })
  layout.width = axis + main.right + S.pad
  layout.height = end + S.pad
  return layout
}

/** The point and size of the drop target of a placement, or `undefined` when the layout has none. */
export function placementBox(
  layout: SfcLayout,
  placement: SfcPlacement,
): { x: number; y: number; w: number; h: number } | undefined {
  const around = (point: SfcPoint | undefined, w: number, h: number) =>
    point ? { x: point.x - w / 2, y: point.y - h / 2, w, h } : undefined
  switch (placement.type) {
    case 'insert-pair':
      return around(layout.gaps.get(gapKey(placement.ref, placement.index)), 64, 14)
    case 'add-jump':
      return around(layout.ends.get(sequenceKey(placement.ref)), 64, 14)
    case 'add-line':
      return around(layout.branchAdds.get(placement.branchId), 28, 22)
    case 'add-action':
    case 'branch-element': {
      const id = placement.type === 'add-action' ? placement.stepId : placement.elementId
      const node = layout.nodes.find((candidate) => candidate.element.id === id)
      if (!node) return undefined
      const isStep = node.element.kind === 'step'
      const halfW = node.element.kind === 'step' ? stepWidth(node.element) / 2 + 6 : S.transHalf + 10
      const h = isStep ? S.stepH + 12 : 26
      const centreY = isStep ? node.y + S.stepH / 2 : node.y + node.h / 2
      return { x: node.x - halfW, y: centreY - h / 2, w: halfW * 2, h }
    }
    default: {
      const exhaustive: never = placement
      return exhaustive
    }
  }
}
