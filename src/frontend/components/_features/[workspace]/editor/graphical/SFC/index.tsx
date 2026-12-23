/** SFC chart editor: elements placed by the layout; free pan and zoom. */

import type { Node, ReactFlowInstance } from '@xyflow/react'
import {
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type SyntheticEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { v4 as uuidv4 } from 'uuid'

import type { PLCVariable } from '../../../../../../../middleware/shared/ports/types'
import { useCapabilities, useProject } from '../../../../../../../middleware/shared/providers'
import { layoutChart, placementBox } from '../../../../../../../middleware/shared/utils/sfc-layout/layout'
import {
  allElements,
  applyPlacement,
  branchDepth,
  convertBranch,
  createInitialChart,
  deleteAction,
  deleteElement,
  findElement,
  isSfcChart,
  locateElement,
  placementsFor,
  renameVariableReferences,
  setBranchLineCount,
  setInitialStep,
  SFC_IEC_QUALIFIERS,
  SFC_MAX_BRANCH_DEPTH,
  SFC_STEP_QUALIFIERS,
  SFC_TIMED_QUALIFIERS,
  type SfcChart,
  type SfcEditResult,
  type SfcPlacement,
  type SfcQualifier,
  sfcQualifiersFor,
  type SfcTool,
  updateElement,
} from '../../../../../../../middleware/shared/utils/sfc-layout/model'
import { useDebugCompositeKey } from '../../../../../../hooks/use-debug-composite-key'
import { useIsEditingLocked } from '../../../../../../hooks/use-editing-lock'
import { usePouSnapshot } from '../../../../../../hooks/use-pou-snapshot'
import { useStableCallback } from '../../../../../../hooks/use-stable-callback'
import { newVariableTypeForExpected } from '../../../../../../services/graphical-scope'
import { reloadSfcPouFromExternalChange } from '../../../../../../services/save-actions'
import { useOpenPLCStore, useOpenPLCStoreApi } from '../../../../../../store'
import { type LinkedRevert, renameInBlock } from '../../../../../../store/slices/shared/linked-pous'
import { cn } from '../../../../../../utils/cn'
import { flowViewRect } from '../../../../../../utils/debug-diagram-viewport'
import {
  isEditableEventTarget,
  isSfcPlacementElement,
  PLACEMENT_TARGET_ATTRIBUTE,
  sfcElementFromDragTypes,
} from '../../../../../../utils/graphical/placement-elements'
import { getLiteralType, isLegalIdentifier } from '../../../../../../utils/keywords'
import { pouRelativePath } from '../../../../../../utils/PLC/sfc-pou-text'
import { sfcBadgesWidth, sfcConditionParts, sfcElementsInView } from '../../../../../../utils/sfc-debug'
import { useLadderThemePalette } from '../../../../../_atoms/graphical-editor/ladder/rung-view'
import { ReactFlowPanel } from '../../../../../_atoms/react-flow'
import { RungMenu, type RungMenuItem } from '../../../../../_molecules/graphical-editor/ladder/rung/rung-menu'
import {
  SfcChartView,
  SfcChartViewProvider,
  type SfcChartViewValue,
  type SfcEditing,
  type SfcSelection,
  type SfcTarget,
} from '../../../../../_molecules/graphical-editor/sfc/chart-view'
import { type SfcOption, SfcOptionMenu } from '../../../../../_molecules/graphical-editor/sfc/option-menu'
import { useToast } from '../../../../[app]/toast/use-toast'
import { usePouDiff } from '../../pou-diff/context'
import { useBoundPou, useIsGraphicalEditorActive } from '../active-context'
import { useGraphicalPlacement } from '../placement/placement-context'
import { QUALIFIER_DESCRIPTION, SfcActionDialog, SfcBranchDialog, SfcStepDialog, SfcTransitionDialog } from './dialogs'

const PRO_OPTIONS = { hideAttribution: true }
const CONTROLS_CONFIG = { showInteractive: false }
const FIT_VIEW_OPTIONS = { maxZoom: 1, padding: 0.15 }
const PLACEMENT_SWALLOW_MS = 500
const PLACEMENT_EXCLUDED_SELECTOR = '.react-flow__controls, .react-flow__minimap, .react-flow__panel'
/** How far outside a target's box a click or drop still counts, in chart px. */
const TARGET_REACH = 14

const CHART_NODES: Node[] = [
  { id: 'sfc-chart', type: 'sfcChart', position: { x: 0, y: 0 }, data: {}, draggable: false, selectable: false },
]
const NODE_TYPES = { sfcChart: SfcChartView }

const TOOL_LABEL: Record<SfcTool, string> = {
  step: 'A step',
  transition: 'A transition',
  action: 'An action',
  alternative: 'An alternative branch',
  parallel: 'A parallel branch',
  jump: 'A jump',
}

const TOOL_HINT: Record<SfcTool, string> = {
  step: 'Place it on a wire between two elements.',
  transition: 'Place it on a transition to add an alternative line.',
  action: 'Place it on a step.',
  alternative: 'Place it on a transition, or on a step between two transitions.',
  parallel: 'Place it on a step other than the initial step.',
  jump: 'Place it at the end of the chart or of an alternative line.',
}

type MenuState = { at: { x: number; y: number }; items: RungMenuItem[] }
type OptionMenuState = { anchor: { left: number; top: number; bottom: number }; label: string; options: SfcOption[] }

const NO_VARIABLES: readonly PLCVariable[] = []

const isBoolVariable = (variable: PLCVariable): boolean =>
  variable.type.definition === 'base-type' && variable.type.value.toUpperCase() === 'BOOL'

/** A key reaches the chart from inside its canvas, or from no focused element; not from another panel (the variables). */
const isChartKeyTarget = (target: EventTarget | null, canvas: HTMLElement | null): boolean =>
  !(target instanceof Node) || target === document.body || (canvas !== null && canvas.contains(target))

/** The current text of the field being edited, or undefined when the element is gone. */
function editedText(chart: SfcChart, editing: SfcEditing): string | undefined {
  const element = findElement(chart, editing.id)?.element
  if (editing.field === 'name') return element?.kind === 'step' ? element.name : undefined
  if (editing.field === 'condition') return element?.kind === 'transition' ? element.condition : undefined
  const action =
    element?.kind === 'step' ? element.actions.find((candidate) => candidate.id === editing.actionId) : undefined
  if (!action) return undefined
  return editing.field === 'actionName' ? action.text : action.time
}

/** Two charts with the same elements and text; ids included, so an element that was replaced is a change. */
const sameChart = (a: SfcChart, b: SfcChart): boolean => a === b || JSON.stringify(a) === JSON.stringify(b)

const isStepPhase = (qualifier: SfcQualifier): boolean =>
  qualifier === 'entry' || qualifier === 'active' || qualifier === 'exit'

/** A plain variable name, or a member or element of one. */
const VARIABLE_NAME = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*|\[[^[\]]+\])*$/

/**
 * What a name typed into a variable action stands for: one of the chart's action blocks (with or without `()`),
 * code, or a variable.
 */
function typedActionKind(text: string, actionBlocks: readonly string[]): 'block' | 'inline' | 'variable' {
  const name = text.replace(/\(\s*\)$/, '').trim()
  if (actionBlocks.some((block) => block.toUpperCase() === name.toUpperCase())) return 'block'
  return VARIABLE_NAME.test(text) ? 'variable' : 'inline'
}

const hasOpenDialog = (): boolean => document.querySelector('[role="dialog"][data-state="open"]') !== null

export default function SfcEditor() {
  const pouName = useBoundPou()
  const isActive = useIsGraphicalEditorActive()
  const isDebuggerVisible = useOpenPLCStore((state) => state.workspace.isDebuggerVisible)
  const pouVariables = useOpenPLCStore(
    (state) => state.project.data.pous.find((pou) => pou.name === pouName)?.interface?.variables ?? NO_VARIABLES,
  )
  const sfcBlocks = useOpenPLCStore((state) => state.sfcBlocks)
  const createVariable = useOpenPLCStore((state) => state.projectActions.createVariable)
  const palette = useLadderThemePalette()
  const placement = useGraphicalPlacement()
  const { toast } = useToast()
  const readOnly = useIsEditingLocked()
  const diff = usePouDiff()?.diff.sfc ?? null

  const storedChart = useOpenPLCStore(
    (state) => state.project.data.pous.find((pou) => pou.name === pouName)?.body.value,
  )
  const updatePou = useOpenPLCStore((state) => state.projectActions.updatePou)
  const markUnsaved = useOpenPLCStore((state) => state.sharedWorkspaceActions.handleFileAndWorkspaceSavedState)
  const emptyChart = useMemo(createInitialChart, [])
  const chart: SfcChart = isSfcChart(storedChart) ? storedChart : emptyChart
  const { captureAndPush } = usePouSnapshot()
  /**
   * Stores a chart change with an undo snapshot taken first, as FBD does. A builder runs after the snapshot, so a
   * variable it creates is undone with the change. `linked` names the other POUs the same edit rewrites, undone with it,
   * and `linkedRevert` the rename that undoes it in one of them edited since.
   * A chart equal to the current one, with nothing linked, is not stored, so it adds no undo step.
   */
  const setChart = useCallback(
    (change: SfcChart | (() => SfcChart), linked: readonly string[] = [], linkedRevert?: LinkedRevert) => {
      if (typeof change !== 'function' && linked.length === 0 && sameChart(change, chart)) return
      captureAndPush(pouName, linked, linkedRevert)
      const next = typeof change === 'function' ? change() : change
      updatePou({ name: pouName, content: { language: 'sfc', value: next } })
      markUnsaved(pouName)
    },
    [pouName, chart, updatePou, markUnsaved, captureAndPush],
  )
  const [selection, setSelection] = useState<SfcSelection | null>(null)
  const [editing, setEditing] = useState<SfcEditing | null>(null)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [dragTool, setDragTool] = useState<SfcTool | null>(null)
  const [hoveredTarget, setHoveredTarget] = useState<number | null>(null)
  const [optionMenu, setOptionMenu] = useState<OptionMenuState | null>(null)
  const [dialog, setDialog] = useState<SfcSelection | null>(null)
  const [flow, setFlow] = useState<ReactFlowInstance | null>(null)
  const [reveal, setReveal] = useState<{ id: string; tick: number } | null>(null)

  const store = useOpenPLCStoreApi()
  const projectPort = useProject()
  const { hasFileWatcher } = useCapabilities()
  const pouType = useOpenPLCStore((state) => state.project.data.pous.find((pou) => pou.name === pouName)?.pouType)
  const projectPath = useOpenPLCStore((state) => state.project.meta.path)
  useEffect(() => {
    const { project, sfcBlocks: blocks, fileActions } = store.getState()
    const pou = project.data.pous.find((candidate) => candidate.name === pouName)
    if (!hasFileWatcher || !project.meta.path || !pou) return
    if (!projectPort.watchFile || !projectPort.onFileExternalChange) return
    const watched = `${project.meta.path}/${pouRelativePath(pou, project.data.pous, blocks)}`
    void projectPort.watchFile(watched)
    const stop = projectPort.onFileExternalChange((filePath) => {
      if (filePath !== watched || !fileActions.getSavedState({ name: pouName })) return
      void reloadSfcPouFromExternalChange(store, projectPort, pouName).then((outcome) => {
        if (outcome.kind === 'applied') {
          setSelection(null)
          setEditing(null)
          setDialog(null)
          setMenu(null)
          setOptionMenu(null)
        }
        if (outcome.kind === 'parse-failed') {
          toast({
            title: 'File not reloaded',
            description: `${outcome.filePath} changed on disk and could not be read: ${outcome.message}. The editor kept its content.`,
            variant: 'warn',
          })
        }
      })
    })
    return () => {
      stop()
      void projectPort.unwatchFile?.(watched)
    }
  }, [store, projectPort, hasFileWatcher, pouName, pouType, toast, projectPath])
  const swallowUntilRef = useRef(0)
  const canvasRef = useRef<HTMLDivElement>(null)

  const fittedRef = useRef(false)
  useEffect(() => {
    const pane = canvasRef.current
    if (!flow || !pane) return
    let frame = 0
    const fit = () => {
      if (fittedRef.current || pane.clientWidth === 0 || pane.clientHeight === 0) return
      if (!flow.getNodes()[0]?.measured?.width) {
        frame = requestAnimationFrame(fit)
        return
      }
      fittedRef.current = true
      void flow.fitView(FIT_VIEW_OPTIONS)
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(pane)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [flow])

  const armed = placement?.armed ?? null
  const armedTool: SfcTool | null = armed !== null && isSfcPlacementElement(armed) ? armed : null
  const tool = readOnly ? null : (armedTool ?? dragTool)

  const showsDebug = isDebuggerVisible && isActive
  const shown = diff?.chart ?? chart
  const layout = useMemo(
    () =>
      layoutChart(
        shown,
        showsDebug
          ? {
              transitionExtra: (transition) =>
                transition.type === 'inline'
                  ? sfcBadgesWidth(sfcConditionParts(transition.condition.trim(), pouVariables))
                  : 0,
            }
          : undefined,
      ),
    [shown, showsDebug, pouVariables],
  )

  const setDebugEditorViewport = useOpenPLCStore((state) => state.workspaceActions.setDebugEditorViewport)
  const getCompositeKey = useDebugCompositeKey()
  const tracksDebugView = isDebuggerVisible && isActive && flow !== null
  const debugViewFrameRef = useRef(0)
  const reportDebugView = useStableCallback(() => {
    debugViewFrameRef.current = 0
    const pane = canvasRef.current?.querySelector<HTMLElement>('.react-flow')
    if (!flow || !pane) return
    const view = flowViewRect(flow.getViewport(), pane.clientWidth, pane.clientHeight)
    setDebugEditorViewport({ pouName, elementIds: sfcElementsInView(layout, view) })
  })
  const scheduleDebugView = useStableCallback(() => {
    if (debugViewFrameRef.current === 0) debugViewFrameRef.current = requestAnimationFrame(reportDebugView)
  })
  useEffect(() => {
    const pane = canvasRef.current
    if (!tracksDebugView || !pane) return
    reportDebugView()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleDebugView)
    observer?.observe(pane)
    return () => {
      observer?.disconnect()
      cancelAnimationFrame(debugViewFrameRef.current)
      debugViewFrameRef.current = 0
    }
  }, [tracksDebugView, layout, reportDebugView, scheduleDebugView])
  const debug = useMemo(
    () => (showsDebug ? { keyOf: getCompositeKey, variables: pouVariables } : null),
    [showsDebug, getCompositeKey, pouVariables],
  )

  const targetsOf = useCallback(
    (kind: SfcTool): SfcTarget[] =>
      placementsFor(chart, kind).flatMap((candidate) => {
        const box = placementBox(layout, candidate)
        return box ? [{ placement: candidate, box }] : []
      }),
    [chart, layout],
  )
  const targets = useMemo(() => (tool ? targetsOf(tool) : []), [tool, targetsOf])
  const handles = useMemo(() => targetsOf('step'), [targetsOf])

  const refuse = useCallback(
    (message: string, title = 'Not possible') => toast({ title, description: message, variant: 'fail' }),
    [toast],
  )

  const commit = useCallback(
    (result: SfcEditResult): boolean => {
      if (!result.ok) {
        refuse(result.message)
        return false
      }
      setChart(result.chart)
      return true
    },
    [refuse, setChart],
  )

  /** Applies a placement, selects what it added and opens its text for editing. */
  const place = useCallback(
    (target: SfcPlacement) => {
      const result = applyPlacement(chart, target)
      if (!commit(result) || !result.ok || !result.focusId) return
      const revealId = target.type === 'add-action' ? target.stepId : result.focusId
      setReveal((previous) => ({ id: revealId, tick: (previous?.tick ?? 0) + 1 }))
      if (target.type === 'add-action') {
        setSelection({ id: target.stepId, actionId: result.focusId })
        setEditing({ id: target.stepId, actionId: result.focusId, field: 'actionName' })
        return
      }
      const added = findElement(result.chart, result.focusId)?.element
      setSelection({ id: result.focusId })
      if (added?.kind === 'step') setEditing({ id: added.id, field: 'name' })
      else if (added?.kind === 'transition') setEditing({ id: added.id, field: 'condition' })
      else setEditing(null)
    },
    [chart, commit],
  )

  const targetAt = useCallback(
    (clientX: number, clientY: number, candidates: readonly SfcTarget[]): number | null => {
      if (!flow) return null
      const point = flow.screenToFlowPosition({ x: clientX, y: clientY })
      let best: number | null = null
      let bestDistance = Infinity
      candidates.forEach(({ box }, index) => {
        const inside =
          point.x >= box.x - TARGET_REACH &&
          point.x <= box.x + box.w + TARGET_REACH &&
          point.y >= box.y - TARGET_REACH &&
          point.y <= box.y + box.h + TARGET_REACH
        if (!inside) return
        const distance = Math.hypot(point.x - (box.x + box.w / 2), point.y - (box.y + box.h / 2))
        if (distance < bestDistance) {
          best = index
          bestDistance = distance
        }
      })
      return best
    },
    [flow],
  )

  const placeAt = useCallback(
    (kind: SfcTool, clientX: number, clientY: number): boolean => {
      const candidates = targetsOf(kind)
      const index = targetAt(clientX, clientY, candidates)
      if (index === null) {
        refuse(TOOL_HINT[kind], `${TOOL_LABEL[kind]} cannot go here`)
        return false
      }
      place(candidates[index].placement)
      return true
    },
    [targetsOf, targetAt, refuse, place],
  )

  useEffect(() => {
    if (!tool) setHoveredTarget(null)
  }, [tool])

  useEffect(() => {
    const canvas = canvasRef.current
    const node = reveal ? layout.nodes.find((candidate) => candidate.element.id === reveal.id) : undefined
    if (!flow || !canvas || !node) return
    const frame = window.requestAnimationFrame(() => {
      const bounds = canvas.getBoundingClientRect()
      const point = flow.flowToScreenPosition({ x: node.x, y: node.y + node.h / 2 })
      const margin = 60
      const inView =
        point.x > bounds.left + margin &&
        point.x < bounds.right - margin &&
        point.y > bounds.top + margin &&
        point.y < bounds.bottom - margin
      if (!inView) void flow.setCenter(node.x, node.y + node.h / 2, { zoom: flow.getZoom(), duration: 200 })
    })
    return () => window.cancelAnimationFrame(frame)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal])

  const removeSelection = useCallback(() => {
    if (!selection) return
    if (selection.actionId) setChart(deleteAction(chart, selection.id, selection.actionId))
    else if (!commit(deleteElement(chart, selection.id))) return
    setSelection(null)
    setEditing(null)
  }, [chart, selection, commit, setChart])

  const insertAfter = useCallback(
    (id: string) => {
      const location = locateElement(chart, id)
      if (location) place({ type: 'insert-pair', tool: 'step', ref: location.ref, index: location.index + 1 })
    },
    [chart, place],
  )

  useEffect(() => {
    if (!isActive || readOnly) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isEditableEventTarget(event.target) || hasOpenDialog() || menu !== null || optionMenu !== null || !selection)
        return
      if (!isChartKeyTarget(event.target, canvasRef.current)) return
      const element = findElement(chart, selection.id)?.element
      if (!element) return
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault()
        removeSelection()
      } else if (event.key === 'Escape') {
        setSelection(null)
      } else if (event.key === 'Enter' && !selection.actionId && element.kind === 'step') {
        event.preventDefault()
        insertAfter(element.id)
      } else if (event.key === 'F2') {
        event.preventDefault()
        if (selection.actionId) setEditing({ id: selection.id, actionId: selection.actionId, field: 'actionName' })
        else if (element.kind === 'transition') setEditing({ id: element.id, field: 'condition' })
        else if (element.kind === 'step') setEditing({ id: element.id, field: 'name' })
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [isActive, readOnly, selection, chart, removeSelection, insertAfter, menu, optionMenu])

  /** Why a variable action cannot drive `name`, an existing variable that is not BOOL; null when it can. */
  const variableActionRefusal = useCallback(
    (name: string): string | null => {
      const existing = pouVariables.find((variable) => variable.name.toLowerCase() === name.toLowerCase())
      return existing && !isBoolVariable(existing) ? `'${existing.name}' is not a BOOL variable.` : null
    },
    [pouVariables],
  )

  /** The name a variable action stores: an existing variable's own spelling, or a new BOOL variable of this POU. */
  const bindVariable = useCallback(
    (name: string, create: boolean): string => {
      const existing = pouVariables.find((variable) => variable.name.toLowerCase() === name.toLowerCase())
      if (existing) return existing.name
      if (!create || !isLegalIdentifier(name)[0] || getLiteralType(name)) return name
      const result = createVariable({
        data: {
          id: uuidv4(),
          name,
          type: newVariableTypeForExpected('BOOL'),
          class: 'local',
          location: '',
          documentation: '',
          debug: false,
        },
        scope: 'local',
        associatedPou: pouName,
      })
      if (!result.ok) refuse(result.message ?? `The variable '${name}' could not be created.`)
      return name
    },
    [pouVariables, createVariable, pouName, refuse],
  )

  const chartActionBlocks = useMemo(
    () =>
      (sfcBlocks ?? []).filter((block) => block.pou === pouName && block.kind === 'action').map((block) => block.name),
    [sfcBlocks, pouName],
  )

  const commitEdit = useCallback(
    (raw: string, create: boolean) => {
      if (!editing) return
      const value = raw.trim()
      setEditing(null)
      if (value === editedText(chart, editing)) return
      if (editing.field === 'name') {
        const [legal, reason] = isLegalIdentifier(value)
        if (!legal) return refuse(`'${value}' ${reason}.`)
        const taken = allElements(chart).some(
          (element) =>
            element.id !== editing.id && element.kind === 'step' && element.name.toUpperCase() === value.toUpperCase(),
        )
        if (taken) return refuse(`A step or label '${value}' has already been defined.`)
        const previous = findElement(chart, editing.id)?.element
        const oldName = previous?.kind === 'step' ? previous.name : ''
        let next = updateElement(chart, editing.id, (element) => {
          if (element.kind === 'step') element.name = value
        })
        for (const element of allElements(next)) {
          if (element.kind === 'jump' && element.target.toUpperCase() === oldName.toUpperCase())
            next = updateElement(next, element.id, (jump) => {
              if (jump.kind === 'jump') jump.target = value
            })
        }
        const blocks = (sfcBlocks ?? []).filter((block) => block.pou === pouName).map((block) => block.name)
        setChart(renameVariableReferences(next, oldName, value), blocks, { from: value, to: oldName })
        for (const block of blocks) if (renameInBlock(store.getState(), block, oldName, value)) markUnsaved(block)
        store.getState().snapshotActions.recordLinkedExpected(pouName)
        return
      }
      const edited = findElement(chart, editing.id)?.element
      const editedAction =
        edited?.kind === 'step' ? edited.actions.find((candidate) => candidate.id === editing.actionId) : undefined
      const stepPhase = editedAction !== undefined && isStepPhase(editedAction.qualifier)
      const phaseKind =
        editing.field === 'actionName' && stepPhase && value ? typedActionKind(value, chartActionBlocks) : null
      if (phaseKind === 'variable')
        return refuse(
          `'${value}' is not an action block of this chart. An ${editedAction?.qualifier} action runs code: write inline code or name an action block.`,
        )
      const bindsVariable =
        editing.field === 'actionName' &&
        value !== '' &&
        !stepPhase &&
        editedAction?.type === 'variable' &&
        typedActionKind(value, chartActionBlocks) === 'variable'
      const notBool = bindsVariable ? variableActionRefusal(value) : null
      if (notBool) return refuse(notBool)
      setChart(() =>
        updateElement(chart, editing.id, (element) => {
          if (editing.field === 'condition' && element.kind === 'transition') element.condition = value
          if (element.kind !== 'step') return
          const action = element.actions.find((candidate) => candidate.id === editing.actionId)
          if (!action) return
          if (editing.field === 'actionName') {
            const typed =
              phaseKind ?? (action.type === 'variable' && value ? typedActionKind(value, chartActionBlocks) : null)
            if (typed === 'block') action.type = 'block'
            if (typed === 'inline') action.type = 'inline'
            action.text = action.type === 'variable' && value ? bindVariable(value, create) : value
          }
          if (editing.field === 'actionTime') action.time = value
        }),
      )
    },
    [
      chart,
      editing,
      refuse,
      bindVariable,
      variableActionRefusal,
      setChart,
      chartActionBlocks,
      sfcBlocks,
      pouName,
      store,
      markUnsaved,
    ],
  )

  const openMenu = (event: ReactMouseEvent, items: RungMenuItem[]) =>
    setMenu({ at: { x: event.clientX, y: event.clientY }, items })

  const addStepAction = (stepId: string, qualifier: SfcQualifier) => {
    const result = applyPlacement(chart, { type: 'add-action', stepId })
    if (!result.ok || !result.focusId) return
    const actionId = result.focusId
    setChart(
      updateElement(result.chart, stepId, (element) => {
        const action = element.kind === 'step' ? element.actions.find((candidate) => candidate.id === actionId) : null
        if (!action) return
        action.qualifier = qualifier
        action.type = 'inline'
      }),
    )
    setSelection({ id: stepId, actionId })
    setEditing({ id: stepId, actionId, field: 'actionName' })
  }

  const qualifierOptions = (stepId: string, actionId: string): SfcOption[] => {
    const step = findElement(chart, stepId)?.element
    const edited = step?.kind === 'step' ? step.actions.find((action) => action.id === actionId) : undefined
    const current = edited?.qualifier
    const allowed = sfcQualifiersFor(edited?.type ?? 'variable')
    const option = (qualifier: SfcQualifier): SfcOption => ({
      label: qualifier,
      description: QUALIFIER_DESCRIPTION[qualifier],
      selected: qualifier === current,
      onSelect: () => {
        setChart(
          updateElement(chart, stepId, (element) => {
            const action =
              element.kind === 'step' ? element.actions.find((candidate) => candidate.id === actionId) : null
            if (action) action.qualifier = qualifier
          }),
        )
        if (SFC_TIMED_QUALIFIERS.includes(qualifier)) setEditing({ id: stepId, actionId, field: 'actionTime' })
      },
    })
    return [
      ...SFC_IEC_QUALIFIERS.filter((qualifier) => allowed.includes(qualifier)).map(option),
      null,
      ...SFC_STEP_QUALIFIERS.filter((qualifier) => allowed.includes(qualifier)).map(option),
    ]
  }

  const jumpOptions = (jumpId: string): SfcOption[] => {
    const names = allElements(chart).flatMap((element) => (element.kind === 'step' ? [element.name] : []))
    const jump = findElement(chart, jumpId)?.element
    const current = jump?.kind === 'jump' ? jump.target : ''
    return names.map((name) => ({
      label: name,
      selected: name === current,
      onSelect: () =>
        setChart(
          updateElement(chart, jumpId, (element) => {
            if (element.kind === 'jump') element.target = name
          }),
        ),
    }))
  }

  const openOptions = (event: ReactMouseEvent, label: string, options: SfcOption[]) => {
    const box = event.currentTarget.getBoundingClientRect()
    setOptionMenu({ anchor: { left: box.left, top: box.top, bottom: box.bottom }, label, options })
  }

  const openDialog = (target: SfcSelection) => {
    setMenu(null)
    setOptionMenu(null)
    setEditing(null)
    const element = findElement(chart, target.id)?.element
    if (!element || element.kind === 'jump') return
    setDialog(target)
  }

  const elementItems = (target: SfcSelection): RungMenuItem[] => {
    const element = findElement(chart, target.id)?.element
    if (!element) return []
    const remove: RungMenuItem = {
      label: 'Delete',
      shortcut: 'Del',
      danger: true,
      onSelect: () => {
        if (target.actionId) setChart(deleteAction(chart, target.id, target.actionId))
        else if (!commit(deleteElement(chart, target.id))) return
        setSelection(null)
      },
    }
    if (target.actionId)
      return [
        {
          label: 'Rename',
          shortcut: 'F2',
          onSelect: () => setEditing({ id: target.id, actionId: target.actionId, field: 'actionName' }),
        },
        { label: 'Properties', shortcut: '', onSelect: () => openDialog(target) },
        null,
        remove,
      ]
    switch (element.kind) {
      case 'step':
        return [
          { label: 'Add step below', shortcut: 'Enter', onSelect: () => insertAfter(element.id) },
          { label: 'Add action', shortcut: '', onSelect: () => place({ type: 'add-action', stepId: element.id }) },
          { label: 'Add entry action', shortcut: '', onSelect: () => addStepAction(element.id, 'entry') },
          { label: 'Add active action', shortcut: '', onSelect: () => addStepAction(element.id, 'active') },
          { label: 'Add exit action', shortcut: '', onSelect: () => addStepAction(element.id, 'exit') },
          null,
          {
            label: 'Set as initial step',
            shortcut: '',
            disabled: element.initial,
            onSelect: () => void commit(setInitialStep(chart, element.id)),
          },
          {
            label: 'Parallel branch',
            shortcut: '',
            disabled: element.initial || branchDepth(chart, element.id) >= SFC_MAX_BRANCH_DEPTH,
            onSelect: () => place({ type: 'branch-element', mode: 'parallel', elementId: element.id }),
          },
          { label: 'Properties', shortcut: '', onSelect: () => openDialog({ id: element.id }) },
          null,
          remove,
        ]
      case 'transition':
        return [
          {
            label: 'Edit condition',
            shortcut: 'F2',
            onSelect: () => setEditing({ id: element.id, field: 'condition' }),
          },
          {
            label: 'Alternative branch',
            shortcut: '',
            disabled: branchDepth(chart, element.id) >= SFC_MAX_BRANCH_DEPTH,
            onSelect: () => place({ type: 'branch-element', mode: 'alternative', elementId: element.id }),
          },
          { label: 'Properties', shortcut: '', onSelect: () => openDialog({ id: element.id }) },
          null,
          remove,
        ]
      case 'jump':
        return [remove]
      case 'branch':
        return []
      default: {
        const exhaustive: never = element
        return exhaustive
      }
    }
  }

  const branchItems = (branchId: string): RungMenuItem[] => {
    const branch = findElement(chart, branchId)?.element
    if (branch?.kind !== 'branch') return []
    return [
      {
        label: branch.mode === 'parallel' ? 'Convert to alternative' : 'Convert to parallel',
        shortcut: '',
        onSelect: () => void commit(convertBranch(chart, branchId)),
      },
      { label: 'Add branch', shortcut: '', onSelect: () => place({ type: 'add-line', branchId }) },
      { label: 'Properties', shortcut: '', onSelect: () => openDialog({ id: branchId }) },
      null,
      {
        label: 'Delete branch',
        shortcut: '',
        danger: true,
        onSelect: () => void commit(deleteElement(chart, branchId)),
      },
    ]
  }

  const view: SfcChartViewValue = {
    chart: shown,
    layout,
    palette,
    selection,
    editing,
    targets,
    hoveredTarget,
    handles,
    readOnly,
    debug,
    pouName,
    onSelect: setSelection,
    onStartEdit: setEditing,
    onCommitEdit: commitEdit,
    onCancelEdit: () => setEditing(null),
    onHandleClick: place,
    onElementMenu: (event, target) => openMenu(event, elementItems(target)),
    onBranchMenu: (event, branchId) => openMenu(event, branchItems(branchId)),
    onQualifierClick: (event, stepId, actionId) => openOptions(event, 'Qualifier', qualifierOptions(stepId, actionId)),
    onJumpClick: (event, jumpId) => openOptions(event, 'Jump target', jumpOptions(jumpId)),
    onOpenDialog: openDialog,
    diff,
  }

  const handlePlacementPointerDown = (event: ReactPointerEvent) => {
    if (!armedTool || !placement || event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    swallowUntilRef.current = performance.now() + PLACEMENT_SWALLOW_MS
    const onControls = event.target instanceof Element && event.target.closest(PLACEMENT_EXCLUDED_SELECTOR) !== null
    if (onControls) {
      placement.cancel()
      return
    }
    if (placeAt(armedTool, event.clientX, event.clientY)) placement.consume()
  }

  const swallowAfterPlacement = (event: SyntheticEvent) => {
    if (performance.now() > swallowUntilRef.current) return
    event.preventDefault()
    event.stopPropagation()
    if (event.type === 'click') swallowUntilRef.current = 0
  }

  const handleDragOver = (event: ReactDragEvent) => {
    const dragged = sfcElementFromDragTypes(Array.from(event.dataTransfer.types))
    if (!dragged || readOnly) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    if (dragTool !== dragged) setDragTool(dragged)
    setHoveredTarget(targetAt(event.clientX, event.clientY, targetsOf(dragged)))
  }

  const handleDrop = (event: ReactDragEvent) => {
    const dragged = sfcElementFromDragTypes(Array.from(event.dataTransfer.types))
    setDragTool(null)
    if (!dragged || readOnly) return
    event.preventDefault()
    const { clientX, clientY } = event
    window.setTimeout(() => placeAt(dragged, clientX, clientY), 50)
  }

  const dialogElement = dialog ? findElement(chart, dialog.id)?.element : undefined
  const dialogAction =
    dialogElement?.kind === 'step' && dialog?.actionId
      ? dialogElement.actions.find((action) => action.id === dialog.actionId)
      : undefined
  const closeDialog = () => setDialog(null)
  const variableNames = useMemo(
    () => pouVariables.filter(isBoolVariable).map((variable) => variable.name),
    [pouVariables],
  )
  const blockNames = useMemo(() => {
    const of = (kind: 'action' | 'transition') =>
      sfcBlocks.filter((block) => block.pou === pouName && block.kind === kind).map((block) => block.name)
    return { action: of('action'), transition: of('transition') }
  }, [sfcBlocks, pouName])

  const backgroundConfig = useMemo(() => ({ id: `sfc-bg-${pouName}` }), [pouName])

  return (
    <div className='flex h-full w-full flex-col gap-1' data-testid='sfc-editor'>
      <div
        className={cn(
          'min-h-0 w-full flex-1 rounded-lg border p-1 dark:border-neutral-800',
          tool && 'cursor-crosshair',
        )}
        ref={canvasRef}
        {...{ [PLACEMENT_TARGET_ATTRIBUTE]: 'sfc' }}
        onContextMenu={placement?.handleContextMenu}
        onPointerDownCapture={armedTool ? handlePlacementPointerDown : undefined}
        onMouseDownCapture={swallowAfterPlacement}
        onClickCapture={swallowAfterPlacement}
        onMouseMove={
          armedTool ? (event) => setHoveredTarget(targetAt(event.clientX, event.clientY, targets)) : undefined
        }
        onDragOver={handleDragOver}
        onDragLeave={(event) => {
          if (event.currentTarget.contains(event.relatedTarget instanceof Node ? event.relatedTarget : null)) return
          setDragTool(null)
        }}
        onDrop={handleDrop}
      >
        <SfcChartViewProvider value={view}>
          <ReactFlowPanel
            key='sfc-react-flow'
            background={true}
            backgroundConfig={backgroundConfig}
            controls={true}
            controlsConfig={CONTROLS_CONFIG}
            viewportConfig={{
              onInit: setFlow,
              onMove: tracksDebugView ? scheduleDebugView : undefined,
              nodeTypes: NODE_TYPES,
              defaultNodes: CHART_NODES,
              defaultEdges: [],
              nodesDraggable: false,
              nodesConnectable: false,
              elementsSelectable: false,
              deleteKeyCode: null,
              zoomOnDoubleClick: false,
              minZoom: 0.15,
              maxZoom: 3,
              fitView: true,
              fitViewOptions: FIT_VIEW_OPTIONS,
              onPaneClick: () => {
                setSelection(null)
                setEditing(null)
              },
              proOptions: PRO_OPTIONS,
            }}
          />
        </SfcChartViewProvider>
      </div>

      {menu && <RungMenu at={menu.at} items={menu.items} onClose={() => setMenu(null)} />}

      {optionMenu && (
        <SfcOptionMenu
          anchor={optionMenu.anchor}
          label={optionMenu.label}
          options={optionMenu.options}
          onClose={() => setOptionMenu(null)}
        />
      )}

      {dialogElement?.kind === 'step' && dialogAction && (
        <SfcActionDialog
          step={dialogElement}
          action={dialogAction}
          variables={variableNames}
          actionBlocks={blockNames.action}
          onClose={closeDialog}
          onConfirm={(change) => {
            const notBool = change.type === 'variable' && change.text ? variableActionRefusal(change.text) : null
            if (notBool) return refuse(notBool)
            const unchanged =
              change.type === dialogAction.type &&
              change.text === dialogAction.text &&
              change.qualifier === dialogAction.qualifier &&
              change.time === dialogAction.time &&
              (change.type !== 'variable' ||
                !change.text ||
                pouVariables.some((variable) => variable.name.toLowerCase() === change.text.toLowerCase()))
            if (unchanged) return closeDialog()
            setChart(() =>
              updateElement(chart, dialogElement.id, (element) => {
                const action =
                  element.kind === 'step' ? element.actions.find((candidate) => candidate.id === dialogAction.id) : null
                if (!action) return
                Object.assign(action, change)
                if (change.type === 'variable' && change.text) action.text = bindVariable(change.text, true)
              }),
            )
            closeDialog()
          }}
        />
      )}
      {dialogElement?.kind === 'step' && !dialog?.actionId && (
        <SfcStepDialog
          step={dialogElement}
          onClose={closeDialog}
          onConfirm={(change) => {
            if (change.initial && !dialogElement.initial && !commit(setInitialStep(chart, dialogElement.id))) return
            closeDialog()
          }}
        />
      )}
      {dialogElement?.kind === 'transition' && (
        <SfcTransitionDialog
          transition={dialogElement}
          transitionBlocks={blockNames.transition}
          onClose={closeDialog}
          onConfirm={(change) => {
            setChart(
              updateElement(chart, dialogElement.id, (element) => {
                if (element.kind === 'transition') Object.assign(element, change)
              }),
            )
            closeDialog()
          }}
        />
      )}
      {dialogElement?.kind === 'branch' && (
        <SfcBranchDialog
          branch={dialogElement}
          onClose={closeDialog}
          onConfirm={(change) => {
            const converted = change.mode === dialogElement.mode ? null : convertBranch(chart, dialogElement.id)
            if (converted && !converted.ok) return refuse(converted.message)
            if (commit(setBranchLineCount(converted?.ok ? converted.chart : chart, dialogElement.id, change.lines)))
              closeDialog()
          }}
        />
      )}
    </div>
  )
}
