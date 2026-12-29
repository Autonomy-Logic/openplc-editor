import { type ReactFlowState, useStore } from '@xyflow/react'
import {
  createContext,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
  type SVGProps,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react'
import { useShallow } from 'zustand/react/shallow'

import { LADDER_TYPOGRAPHY, type LadderPalette } from '../../../../../middleware/shared/utils/ladder-layout/style'
import {
  overlapsDrawnArea,
  sfcDrawnArea,
  sfcDrawnTiles,
} from '../../../../../middleware/shared/utils/sfc-layout/drawn-area'
import {
  actionColumns,
  actionText,
  qualifierText,
  SFC_STYLE,
  type SfcLayout,
  type SfcNodeLayout,
  stepWidth,
  transitionText,
} from '../../../../../middleware/shared/utils/sfc-layout/layout'
import type { SfcChart, SfcPlacement } from '../../../../../middleware/shared/utils/sfc-layout/model'
import { useDebugVariableValue } from '../../../../hooks/use-debug-value'
import { getScopeCompletions, type ScopeCompletion } from '../../../../services/graphical-scope'
import { DIFF_EDGE_STROKE } from '../../../../services/pou-diff/pou-diff'
import type { SfcDiff, SfcDiffMark } from '../../../../services/pou-diff/sfc-diff'
import { useOpenPLCStore, useOpenPLCStoreApi } from '../../../../store'
import {
  SFC_BADGE,
  sfcActionDebugName,
  sfcBadgeLabel,
  sfcBadgeWidth,
  type SfcConditionPart,
  sfcConditionParts,
  sfcDeclaredName,
  sfcStepActiveName,
} from '../../../../utils/sfc-debug'
import { GraphicalEditorAutocomplete } from '../../../_atoms/graphical-editor/autocomplete'

/** The selected element, or one action row of a step. */
export type SfcSelection = { id: string; actionId?: string }

export type SfcEditField = 'name' | 'condition' | 'actionName' | 'actionTime'
export type SfcEditing = { id: string; actionId?: string; field: SfcEditField }

export type SfcTarget = { placement: SfcPlacement; box: { x: number; y: number; w: number; h: number } }

export type SfcChartViewValue = {
  chart: SfcChart
  layout: SfcLayout
  palette: LadderPalette
  selection: SfcSelection | null
  editing: SfcEditing | null
  /** Drop targets of the element being placed; empty when nothing is being placed. */
  targets: readonly SfcTarget[]
  hoveredTarget: number | null
  /** Insert handles shown on the wires while nothing is being placed. */
  handles: readonly SfcTarget[]
  readOnly: boolean
  /** Debug session: the key holding the value of a name of the POU, and the POU's variables. Null outside one. */
  debug: {
    keyOf: (name: string) => string
    variables: ReadonlyArray<{ name: string; type: { definition: string; value: string } }>
  } | null
  onSelect: (selection: SfcSelection | null) => void
  onStartEdit: (editing: SfcEditing) => void
  /** The POU whose variables the name of a variable action is completed from. */
  pouName: string
  /** `createVariable`: requested variable does not exist. */
  onCommitEdit: (value: string, createVariable: boolean) => void
  onCancelEdit: () => void
  onHandleClick: (placement: SfcPlacement) => void
  onElementMenu: (event: ReactMouseEvent, selection: SfcSelection) => void
  onBranchMenu: (event: ReactMouseEvent, branchId: string) => void
  onQualifierClick: (event: ReactMouseEvent, stepId: string, actionId: string) => void
  onJumpClick: (event: ReactMouseEvent, jumpId: string) => void
  /** Double click: dialog of an element, action row or branch. */
  onOpenDialog: (target: SfcSelection) => void
  /** Under a review: what the agent added and changed, marked on the chart. Null otherwise. */
  diff: SfcDiff | null
}

const SfcChartViewContext = createContext<SfcChartViewValue | null>(null)
export const SfcChartViewProvider = SfcChartViewContext.Provider

const S = SFC_STYLE
const FONT = LADDER_TYPOGRAPHY.family
const TARGET_GREEN = '#14a44d'

type InlineInputProps = {
  x: number
  y: number
  width: number
  initial: string
  centred?: boolean
  palette: LadderPalette
  /** Variable action name: completes BOOL variables of the POU, offers to create one. */
  variablesOf?: string
  onCommit: (value: string, createVariable: boolean) => void
  onCancel: () => void
  onOpenDialog: () => void
}

type SuggestionsHandle = HTMLDivElement & { triggerSubmit?: () => void }

type VariableSuggestionsProps = {
  pouName: string
  value: string
  keyPressed: string
  handle: RefObject<SuggestionsHandle>
  onPick: (name: string, createVariable: boolean) => void
}

/** Variable list of the LD/FBD name fields. */
const VariableSuggestions = ({ pouName, value, keyPressed, handle, onPick }: VariableSuggestionsProps) => {
  const store = useOpenPLCStoreApi()
  const [candidates, setCandidates] = useState<ScopeCompletion[]>([])

  useEffect(() => {
    let cancelled = false
    void getScopeCompletions(store, pouName, value, 'BOOL').then((items) => {
      if (!cancelled) setCandidates(items)
    })
    return () => {
      cancelled = true
    }
  }, [store, pouName, value])

  return (
    <GraphicalEditorAutocomplete
      ref={handle}
      isOpen
      keyPressed={keyPressed}
      searchValue={value}
      variables={candidates.map((candidate) => ({ id: candidate.insertText, name: candidate.insertText }))}
      submit={({ variable }) => onPick(variable.id === 'add' ? value.trim() : variable.name, variable.id === 'add')}
    />
  )
}

const InlineInput = ({
  x,
  y,
  width,
  initial,
  centred,
  palette,
  variablesOf,
  onCommit,
  onCancel,
  onOpenDialog,
}: InlineInputProps) => {
  const [value, setValue] = useState(initial)
  const [keyPressed, setKeyPressed] = useState('')
  const ref = useRef<HTMLInputElement>(null)
  const suggestions = useRef<SuggestionsHandle>(null)
  const settled = useRef(false)

  useEffect(() => {
    ref.current?.focus()
    ref.current?.select()
  }, [])

  const finish = (name: string, createVariable: boolean) => {
    if (settled.current) return
    settled.current = true
    onCommit(name, createVariable)
  }
  const settle = (commit: boolean) => {
    if (commit) return finish(value, false)
    if (settled.current) return
    settled.current = true
    onCancel()
  }

  return (
    <div className='nodrag nopan nowheel absolute' style={{ left: x, top: y, width, height: 20 }}>
      <input
        ref={ref}
        value={value}
        spellCheck={false}
        className='block rounded-sm outline-none'
        style={{
          width,
          height: 20,
          padding: '0 3px',
          fontFamily: FONT,
          fontSize: LADDER_TYPOGRAPHY.nameSizePx,
          textAlign: centred ? 'center' : 'left',
          color: palette.text,
          background: palette.bg,
          border: `1px solid ${palette.brand}`,
        }}
        onChange={(event) => setValue(event.target.value)}
        onBlur={() => settle(true)}
        onKeyDown={(event) => {
          event.stopPropagation()
          if (event.key === 'Escape') return settle(false)
          if (!variablesOf) {
            if (event.key === 'Enter') settle(true)
            return
          }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            setKeyPressed(event.key)
          }
          if (event.key === 'Enter' || event.key === 'Tab') {
            event.preventDefault()
            if (value.trim() === '' || !suggestions.current?.triggerSubmit) settle(true)
            else suggestions.current.triggerSubmit()
          }
        }}
        onKeyUp={() => setKeyPressed('')}
        onPointerDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => {
          event.stopPropagation()
          settle(false)
          onOpenDialog()
        }}
      />
      {variablesOf && (
        <VariableSuggestions
          pouName={variablesOf}
          value={value}
          keyPressed={keyPressed}
          handle={suggestions}
          onPick={finish}
        />
      )}
    </div>
  )
}

const bodyWidth = (node: SfcNodeLayout): number => (node.element.kind === 'step' ? stepWidth(node.element) : S.stepW)

const actionListX = (node: SfcNodeLayout): number => node.x + bodyWidth(node) / 2 + S.actionGap

const isOn = (value: string | undefined): boolean =>
  value !== undefined && (value === '1' || value.toUpperCase() === 'TRUE')

/** Draws `children` while the BOOL behind `compositeKey` is TRUE in the running program. */
const WhileOn = ({ compositeKey, children }: { compositeKey: string; children: ReactNode }) =>
  isOn(useDebugVariableValue(compositeKey)) ? <>{children}</> : null

const BADGE_FILL = '#2E7D32'

type ConditionValuesProps = {
  x: number
  y: number
  parts: SfcConditionPart[]
  keys: string[]
  /** Attributes of the condition's own text. */
  text: SVGProps<SVGTextElement>
}

/** An inline condition in a debug session: its text from `x` on baseline `y`, a value badge after each variable. */
const ConditionValues = ({ x, y, parts, keys, text }: ConditionValuesProps) => {
  const values = useOpenPLCStore(
    useShallow((state) =>
      keys.map((key) => state.workspace.debugBoolValues.get(key) ?? state.workspace.debugNonBoolValues.get(key)),
    ),
  )
  let left = x
  let badgeIndex = 0
  return (
    <>
      {parts.map((part, index) => {
        const at = left
        left += part.text.length * S.charW
        const value = part.badge ? values[badgeIndex++] : undefined
        const label = part.badge && value !== undefined ? sfcBadgeLabel(part.badge.chars, value) : null
        const badgeAt = left + SFC_BADGE.before
        if (label !== null) left = badgeAt + sfcBadgeWidth(label.length) + SFC_BADGE.after
        return (
          <g key={index}>
            <text x={at} y={y} xmlSpace='preserve' {...text}>
              {part.text}
            </text>
            {label !== null && (
              <g pointerEvents='none' data-sfc-debug-value={part.badge?.operand}>
                <rect
                  x={badgeAt}
                  y={y - 4 - SFC_BADGE.h / 2}
                  width={sfcBadgeWidth(label.length)}
                  height={SFC_BADGE.h}
                  rx={3}
                  fill={BADGE_FILL}
                />
                <text
                  x={badgeAt + SFC_BADGE.pad}
                  y={y - 0.5}
                  fontFamily={FONT}
                  fontSize={10}
                  fontWeight={LADDER_TYPOGRAPHY.semiboldWeight}
                  fill='#ffffff'
                >
                  {label}
                </text>
              </g>
            )}
          </g>
        )
      })}
    </>
  )
}

/** The outline of an element the agent added or changed; the live version of a changed one is its tooltip. */
const DiffOutline = ({
  mark,
  before,
  box,
}: {
  mark: SfcDiffMark
  before: string | undefined
  box: { x: number; y: number; w: number; h: number }
}) => (
  <rect
    data-sfc-diff={mark}
    x={box.x}
    y={box.y}
    width={box.w}
    height={box.h}
    rx={4}
    fill={DIFF_EDGE_STROKE[mark]}
    fillOpacity={0.12}
    stroke={DIFF_EDGE_STROKE[mark]}
    strokeWidth={2.5}
    pointerEvents='none'
  >
    <title>{before ? `${mark}; before: ${before}` : mark}</title>
  </rect>
)

/** How faded an element the agent removed is drawn, under a review. */
const REMOVED_OPACITY = 0.6

const drawnTiles = (state: ReactFlowState): string => sfcDrawnTiles(state.transform, state.width, state.height)
const overlaps = overlapsDrawnArea

/**
 * Chart: one SVG from the layout, text field over the edited label. Draws only what is near the view. Its container
 * turns pointer events back on, which xyflow turns off on a node that is neither draggable nor selectable.
 */
export const SfcChartView = () => {
  const view = useContext(SfcChartViewContext)
  const area = sfcDrawnArea(useStore(drawnTiles))
  if (!view) return null
  const { layout, palette, selection, editing, targets, hoveredTarget, handles, readOnly, debug, diff } = view
  const outline = (id: string, box: { x: number; y: number; w: number; h: number }) => {
    const mark = diff?.marks.get(id)
    return mark ? <DiffOutline mark={mark} before={diff?.before.get(id)} box={box} /> : null
  }
  const inArea = (box: { x: number; y: number; w: number; h: number }) =>
    overlaps(area, box.x, box.y, box.x + box.w, box.y + box.h)

  const text = {
    fontFamily: FONT,
    fontSize: LADDER_TYPOGRAPHY.nameSizePx,
    fill: palette.text,
    style: { userSelect: 'none' as const },
  }
  const small = { ...text, fontSize: LADDER_TYPOGRAPHY.locationSizePx, fill: palette.muted }
  const wire = { stroke: palette.wire, strokeWidth: 1.25, fill: 'none' }
  // A branch the agent added or changed: its rails in the colour of its mark.
  const railWire = (branchId: string) => {
    const mark = diff?.marks.get(branchId)
    if (!mark) return wire
    return {
      ...wire,
      stroke: DIFF_EDGE_STROKE[mark],
      strokeWidth: 3,
      opacity: mark === 'removed' ? REMOVED_OPACITY : 1,
    }
  }
  const isRemoved = (id: string) => diff?.marks.get(id) === 'removed'

  const isSelected = (id: string, actionId?: string) =>
    selection !== null && selection.id === id && selection.actionId === actionId
  const isEditing = (id: string, field: SfcEditField, actionId?: string) =>
    editing !== null && editing.id === id && editing.field === field && editing.actionId === actionId

  const select = (event: ReactMouseEvent, next: SfcSelection) => {
    event.stopPropagation()
    view.onSelect(next)
  }
  const edit = (event: ReactMouseEvent, next: SfcEditing) => {
    event.stopPropagation()
    view.onSelect({ id: next.id, actionId: next.actionId })
    if (!readOnly) view.onStartEdit(next)
  }
  const dialog = (event: ReactMouseEvent, next: SfcSelection) => {
    event.stopPropagation()
    if (!readOnly) view.onOpenDialog(next)
  }
  const menu = (event: ReactMouseEvent, next: SfcSelection) => {
    event.preventDefault()
    event.stopPropagation()
    view.onSelect(next)
    if (!readOnly) view.onElementMenu(event, next)
  }

  const renderNode = (node: SfcNodeLayout) => {
    const { element, x, y } = node
    switch (element.kind) {
      case 'step': {
        const selected = isSelected(element.id)
        const w = stepWidth(element)
        const columns = actionColumns(element)
        const left = x - w / 2
        const listX = actionListX(node)
        return (
          <g key={element.id} data-sfc-element={element.kind} data-sfc-name={element.name}>
            {node.h > S.stepH && <line x1={x} y1={y + S.stepH} x2={x} y2={y + node.h} {...wire} />}
            <rect
              x={left}
              y={y}
              width={w}
              height={S.stepH}
              fill={palette.blockFill}
              stroke={palette.wire}
              strokeWidth={1.25}
              style={{ cursor: 'pointer' }}
              onClick={(event) => select(event, { id: element.id })}
              onDoubleClick={(event) => dialog(event, { id: element.id })}
              onContextMenu={(event) => menu(event, { id: element.id })}
            />
            {outline(element.id, { x: left - 4, y: y - 4, w: w + 8, h: S.stepH + 8 })}
            {element.initial && (
              <rect
                x={left + 4}
                y={y + 4}
                width={w - 8}
                height={S.stepH - 8}
                fill='none'
                stroke={palette.wire}
                strokeWidth={1.25}
                pointerEvents='none'
              />
            )}
            {debug && (
              <WhileOn compositeKey={debug.keyOf(sfcDeclaredName(sfcStepActiveName(element.name), debug.variables))}>
                <rect
                  data-sfc-debug='active-step'
                  x={left}
                  y={y}
                  width={w}
                  height={S.stepH}
                  fill={palette.on}
                  fillOpacity={0.22}
                  stroke={palette.on}
                  strokeWidth={2.5}
                  pointerEvents='none'
                />
              </WhileOn>
            )}
            {selected && (
              <rect
                x={left - 4}
                y={y - 4}
                width={w + 8}
                height={S.stepH + 8}
                rx={5}
                fill='none'
                stroke={palette.brand}
                strokeWidth={2}
                pointerEvents='none'
              />
            )}
            {!isEditing(element.id, 'name') && (
              <text
                x={x}
                y={y + S.stepH / 2 + 4}
                textAnchor='middle'
                {...text}
                fontWeight={LADDER_TYPOGRAPHY.semiboldWeight}
                style={{ ...text.style, cursor: 'text' }}
                onClick={(event) => edit(event, { id: element.id, field: 'name' })}
                onContextMenu={(event) => menu(event, { id: element.id })}
              >
                {element.name}
              </text>
            )}
            {element.kind === 'step' && element.actions.length > 0 && (
              <line x1={x + w / 2} y1={y + 10} x2={listX} y2={y + 10} {...wire} />
            )}
            {element.kind === 'step' &&
              element.actions.map((action, index) => {
                const rowY = y + index * S.actionRowH
                const rowSelected = isSelected(element.id, action.id)
                const stepAction = action.qualifier.length > 2
                const row = { id: element.id, actionId: action.id }
                const debugName = debug ? sfcActionDebugName(action, element.name, debug.variables) : null
                return (
                  <g
                    key={action.id}
                    opacity={isRemoved(action.id) && !isRemoved(element.id) ? REMOVED_OPACITY : undefined}
                    data-sfc-element='action'
                    data-sfc-name={action.text}
                    data-sfc-action-type={action.type}
                    onDoubleClick={(event) => dialog(event, row)}
                  >
                    <rect
                      x={listX}
                      y={rowY}
                      width={columns.qualifierW}
                      height={S.actionRowH}
                      fill={palette.blockHeader}
                      stroke={palette.wire}
                      strokeWidth={1}
                      style={{ cursor: 'pointer' }}
                      onClick={(event) => {
                        select(event, { id: element.id, actionId: action.id })
                        if (!readOnly) view.onQualifierClick(event, element.id, action.id)
                      }}
                      onContextMenu={(event) => menu(event, { id: element.id, actionId: action.id })}
                    />
                    <rect
                      x={listX + columns.qualifierW}
                      y={rowY}
                      width={columns.textW}
                      height={S.actionRowH}
                      fill={palette.blockFill}
                      stroke={palette.wire}
                      strokeWidth={1}
                      style={{ cursor: 'pointer' }}
                      onClick={(event) => select(event, { id: element.id, actionId: action.id })}
                      onContextMenu={(event) => menu(event, { id: element.id, actionId: action.id })}
                    />
                    {debug && debugName && (
                      <WhileOn compositeKey={debug.keyOf(debugName)}>
                        <rect
                          data-sfc-debug='active-action'
                          x={listX + columns.qualifierW}
                          y={rowY}
                          width={columns.textW}
                          height={S.actionRowH}
                          fill={palette.on}
                          fillOpacity={0.22}
                          stroke={palette.on}
                          strokeWidth={1.5}
                          pointerEvents='none'
                        />
                      </WhileOn>
                    )}
                    {!isEditing(element.id, 'actionTime', action.id) && (
                      <text
                        x={listX + 7}
                        y={rowY + 14}
                        {...(stepAction ? small : text)}
                        fontWeight={stepAction ? LADDER_TYPOGRAPHY.regularWeight : LADDER_TYPOGRAPHY.semiboldWeight}
                        pointerEvents='none'
                      >
                        {qualifierText(action)}
                      </text>
                    )}
                    {!isEditing(element.id, 'actionName', action.id) && (
                      <text
                        x={listX + columns.qualifierW + 7}
                        y={rowY + 14}
                        {...text}
                        fill={action.text.trim() === '' ? '#ef4444' : palette.text}
                        fontWeight={
                          action.type === 'block' ? LADDER_TYPOGRAPHY.semiboldWeight : LADDER_TYPOGRAPHY.regularWeight
                        }
                        style={{ ...text.style, cursor: 'text' }}
                        onClick={(event) => edit(event, { id: element.id, actionId: action.id, field: 'actionName' })}
                        onContextMenu={(event) => menu(event, { id: element.id, actionId: action.id })}
                      >
                        {actionText(action)}
                      </text>
                    )}
                    {outline(action.id, {
                      x: listX - 3,
                      y: rowY - 1,
                      w: columns.qualifierW + columns.textW + 6,
                      h: S.actionRowH + 2,
                    })}
                    {rowSelected && (
                      <rect
                        x={listX - 2}
                        y={rowY - 2}
                        width={columns.qualifierW + columns.textW + 4}
                        height={S.actionRowH + 4}
                        rx={3}
                        fill='none'
                        stroke={palette.brand}
                        strokeWidth={2}
                        pointerEvents='none'
                      />
                    )}
                  </g>
                )
              })}
          </g>
        )
      }
      case 'transition': {
        const selected = isSelected(element.id)
        const barY = y + S.transH / 2
        const empty = element.condition.trim() === ''
        return (
          <g
            key={element.id}
            data-sfc-element='transition'
            data-sfc-name={element.condition}
            data-sfc-transition-type={element.type}
            onDoubleClick={(event) => dialog(event, { id: element.id })}
          >
            <line x1={x} y1={y} x2={x} y2={y + S.transH} {...wire} />
            <line
              x1={x - S.transHalf}
              y1={barY}
              x2={x + S.transHalf}
              y2={barY}
              stroke={selected ? palette.brand : palette.wire}
              strokeWidth={3.5}
            />
            {outline(element.id, {
              x: x - S.transHalf - 6,
              y: barY - 12,
              w: S.transHalf * 2 + 22 + transitionText(element).length * S.charW,
              h: 24,
            })}
            <rect
              x={x - S.transHalf - 4}
              y={barY - 10}
              width={S.transHalf * 2 + 8}
              height={20}
              fill='transparent'
              style={{ cursor: 'pointer' }}
              onClick={(event) => select(event, { id: element.id })}
              onContextMenu={(event) => menu(event, { id: element.id })}
            />
            {!isEditing(element.id, 'condition') &&
              (() => {
                const label = {
                  ...text,
                  fill: empty ? '#ef4444' : selected ? palette.brand : palette.text,
                  fontWeight:
                    element.type === 'block' ? LADDER_TYPOGRAPHY.semiboldWeight : LADDER_TYPOGRAPHY.regularWeight,
                  style: { ...text.style, cursor: 'text' },
                  onClick: (event: ReactMouseEvent) => edit(event, { id: element.id, field: 'condition' }),
                  onContextMenu: (event: ReactMouseEvent) => menu(event, { id: element.id }),
                }
                const parts =
                  debug && element.type === 'inline' ? sfcConditionParts(transitionText(element), debug.variables) : []
                if (!debug || !parts.some((part) => part.badge))
                  return (
                    <text x={x + S.transHalf + 12} y={barY + 4} {...label}>
                      {transitionText(element)}
                    </text>
                  )
                return (
                  <ConditionValues
                    x={x + S.transHalf + 12}
                    y={barY + 4}
                    parts={parts}
                    keys={parts.flatMap((part) => (part.badge ? [debug.keyOf(part.badge.operand)] : []))}
                    text={label}
                  />
                )
              })()}
          </g>
        )
      }
      case 'jump': {
        const selected = isSelected(element.id)
        return (
          <g
            key={element.id}
            data-sfc-element='jump'
            data-sfc-name={element.target}
            style={{ cursor: 'pointer' }}
            onClick={(event) => {
              select(event, { id: element.id })
              if (!readOnly) view.onJumpClick(event, element.id)
            }}
            onContextMenu={(event) => menu(event, { id: element.id })}
          >
            <line x1={x} y1={y} x2={x} y2={y + 4} {...wire} />
            <rect x={x - 12} y={y} width={node.right + 14} height={S.jumpH} fill='transparent' />
            {outline(element.id, { x: x - 12, y: y - 2, w: node.right + 14, h: S.jumpH + 4 })}
            <path d={`M${x - 7} ${y + 4}h14l-7 11z`} fill={palette.brand} />
            <text
              x={x + 14}
              y={y + 14}
              {...text}
              fill={element.target ? palette.brand : '#ef4444'}
              fontWeight={selected ? LADDER_TYPOGRAPHY.semiboldWeight : LADDER_TYPOGRAPHY.regularWeight}
            >
              {element.target || 'target?'}
            </text>
          </g>
        )
      }
      default: {
        const exhaustive: never = element
        return exhaustive
      }
    }
  }

  const renderEditor = () => {
    if (!editing) return null
    const node = layout.nodes.find((candidate) => candidate.element.id === editing.id)
    if (!node) return null
    const { element, x, y } = node
    const common = {
      palette,
      onCommit: view.onCommitEdit,
      onCancel: view.onCancelEdit,
      onOpenDialog: () => view.onOpenDialog({ id: editing.id, actionId: editing.actionId }),
    }
    if (editing.field === 'name' && element.kind === 'step')
      return (
        <InlineInput
          x={x - bodyWidth(node) / 2 + 6}
          y={y + 8}
          width={bodyWidth(node) - 12}
          initial={element.name}
          centred
          {...common}
        />
      )
    if (editing.field === 'condition' && element.kind === 'transition')
      return (
        <InlineInput
          x={x + S.transHalf + 8}
          y={y + S.transH / 2 - 10}
          width={Math.max(160, element.condition.length * S.charW + 40)}
          initial={element.condition}
          {...common}
        />
      )
    if (element.kind !== 'step') return null
    const index = element.actions.findIndex((action) => action.id === editing.actionId)
    if (index < 0) return null
    const action = element.actions[index]
    const rowY = y + index * S.actionRowH
    const listX = actionListX(node)
    const columns = actionColumns(element)
    if (editing.field === 'actionName')
      return (
        <InlineInput
          x={listX + columns.qualifierW + 3}
          y={rowY}
          width={Math.max(columns.textW - 6, 150)}
          initial={action.text}
          variablesOf={action.type === 'variable' ? view.pouName : undefined}
          {...common}
        />
      )
    if (editing.field === 'actionTime')
      return <InlineInput x={listX + 3} y={rowY} width={90} initial={action.time || 'T#1s'} {...common} />
    return null
  }

  return (
    <div
      className='relative'
      style={{ width: layout.width, height: layout.height, pointerEvents: 'all' }}
      data-testid='sfc-chart'
    >
      <svg width={layout.width} height={layout.height} style={{ display: 'block', overflow: 'visible' }}>
        {layout.wires.map((segment, index) =>
          overlaps(
            area,
            Math.min(segment.x1, segment.x2),
            Math.min(segment.y1, segment.y2),
            Math.max(segment.x1, segment.x2),
            Math.max(segment.y1, segment.y2),
          ) ? (
            <line key={index} x1={segment.x1} y1={segment.y1} x2={segment.x2} y2={segment.y2} {...wire} />
          ) : null,
        )}
        {layout.rails.map((rail, index) =>
          !overlaps(area, rail.x1, rail.y - 6, rail.x2, rail.y + 6 + S.railGap) ? null : (
            <g
              key={index}
              style={{ cursor: 'pointer' }}
              data-sfc-rail={rail.top ? 'top' : 'bottom'}
              data-sfc-diff={diff?.marks.get(rail.branchId)}
              onDoubleClick={(event) => dialog(event, { id: rail.branchId })}
              onContextMenu={(event) => {
                event.preventDefault()
                event.stopPropagation()
                if (!readOnly) view.onBranchMenu(event, rail.branchId)
              }}
            >
              <line x1={rail.x1} y1={rail.y} x2={rail.x2} y2={rail.y} {...railWire(rail.branchId)} />
              {rail.double && (
                <line
                  x1={rail.x1}
                  y1={rail.y + S.railGap}
                  x2={rail.x2}
                  y2={rail.y + S.railGap}
                  {...railWire(rail.branchId)}
                />
              )}
              <rect
                x={rail.x1}
                y={rail.y - 6}
                width={Math.max(1, rail.x2 - rail.x1)}
                height={12 + (rail.double ? S.railGap : 0)}
                fill='transparent'
              />
            </g>
          ),
        )}
        {layout.nodes.map((node) =>
          !overlaps(area, node.x - node.left, node.y, node.x + node.right, node.y + node.h) ? null : isRemoved(
              node.element.id,
            ) ? (
            <g key={node.element.id} opacity={REMOVED_OPACITY}>
              {renderNode(node)}
            </g>
          ) : (
            renderNode(node)
          ),
        )}

        {targets.length === 0 &&
          !readOnly &&
          handles.map((handle, index) => {
            if (!inArea(handle.box)) return null
            const cx = handle.box.x + handle.box.w / 2
            const cy = handle.box.y + handle.box.h / 2
            return (
              <g
                key={index}
                className='opacity-0 transition-opacity hover:opacity-100'
                style={{ cursor: 'pointer' }}
                data-sfc-handle='insert'
                onClick={(event) => {
                  event.stopPropagation()
                  view.onHandleClick(handle.placement)
                }}
              >
                <circle cx={cx} cy={cy} r={11} fill='transparent' />
                <circle cx={cx} cy={cy} r={7} fill={palette.selectionBand} stroke={palette.brand} strokeWidth={1.5} />
                <path d={`M${cx - 4} ${cy}h8M${cx} ${cy - 4}v8`} stroke={palette.brand} strokeWidth={1.5} />
              </g>
            )
          })}

        {targets.map((target, index) => {
          if (!inArea(target.box)) return null
          const hovered = hoveredTarget === index
          return (
            <rect
              key={index}
              data-sfc-target={target.placement.type}
              x={target.box.x}
              y={target.box.y}
              width={target.box.w}
              height={target.box.h}
              rx={4}
              fill={hovered ? TARGET_GREEN : palette.muted}
              fillOpacity={hovered ? 0.3 : 0.12}
              stroke={hovered ? TARGET_GREEN : palette.muted}
              strokeWidth={hovered ? 2 : 1}
              strokeDasharray={hovered ? undefined : '4 3'}
              pointerEvents='none'
            />
          )
        })}
      </svg>
      {renderEditor()}
    </div>
  )
}
