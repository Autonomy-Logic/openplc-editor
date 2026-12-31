/**
 * The HMI designer: a screen's tab (panels, the running screen on a device and its properties, or its code) and a
 * widget block's tab (code beside preview). Edits go through text patches and the store history.
 */
import { ViewModeToggle } from '@root/frontend/components/_atoms/view-mode-toggle'
import { useProjectLibraryNames } from '@root/frontend/hooks/use-project-libraries'
import { useTargetCapabilities } from '@root/frontend/hooks/use-target-capabilities'
import { loadHmiPlcLibraries } from '@root/frontend/services/hmi-code/plc-libraries'
import { useOpenPLCStore } from '@root/frontend/store'
import { hmiDesignerEntry } from '@root/frontend/store/slices/hmi-designer'
import { cn } from '@root/frontend/utils/cn'
import { hmiPlcDeclarations } from '@root/frontend/utils/PLC/hmi-plc-declarations'
import { toast } from '@root/frontend/utils/toast'
import {
  type HmiCatalogResult,
  type HmiDiagnostic,
  type HmiLibraryArchive,
  type HmiPreviewRequest,
  type HmiThumbnail,
  type HmiWidgetCatalog,
  WIDGET_PREVIEW_ELEMENT,
  WIDGET_PREVIEW_MARGIN,
  WIDGET_PREVIEW_SCREEN,
} from '@root/middleware/shared/ports/hmi-preview-types'
import { useHmiPreview, usePlatform } from '@root/middleware/shared/providers'
import { hmiTextLiteral } from '@root/middleware/shared/utils/hmi/block-checks'
import { hmiSourceForDrop, hmiSourceLiteral } from '@root/middleware/shared/utils/hmi/data-sources'
import {
  bindableInputs,
  bindRefusal,
  inputAccepts,
  momentaryCode,
  momentaryOf,
} from '@root/middleware/shared/utils/hmi/designer/designer-binding'
import {
  canvasElements,
  type DropTarget,
  insertionParent,
  isContainerType,
  placementRefusal,
  widgetIsA,
} from '@root/middleware/shared/utils/hmi/designer/designer-canvas'
import {
  copyElements,
  type DesignerClipboard,
  parseDesignerClipboard,
  pasteElements,
} from '@root/middleware/shared/utils/hmi/designer/designer-clipboard'
import {
  bendsOf,
  designRecords,
  diagramOf,
  formatPath,
  MAX_POINTS,
  MIN_POINTS,
  pathSetsLive,
  pipeProps,
  spreadPoints,
  toDesign,
  withTheirPipes,
} from '@root/middleware/shared/utils/hmi/designer/designer-diagram'
import {
  addElement,
  ancestors,
  deleteElements,
  type DesignerEdit,
  moveElement,
  removeProperty,
  removeSeries,
  renameElement,
  seriesCount,
  setBinding,
  setEvent,
  setProperties,
  setProperty,
  setStates,
  setTheme,
  stString,
} from '@root/middleware/shared/utils/hmi/designer/designer-edits'
import { type DesignerModel, parseDesignerBlock } from '@root/middleware/shared/utils/hmi/designer/designer-model'
import {
  moveSized,
  placementProperties,
  resizeProperties,
  type StackView,
} from '@root/middleware/shared/utils/hmi/designer/designer-span'
import { groupIntoWidget } from '@root/middleware/shared/utils/hmi/designer/group-widget'
import {
  blockBase,
  COMPOSITE_BASE,
  fromWidgetDesign,
  removeWidgetVariable,
  setWidgetDesignSize,
  toWidgetDesign,
  WIDGET_DESIGN_AREA,
  WIDGET_SIZE_DEFAULT,
  widgetCodeOnlyReason,
  widgetDesignScreen,
  widgetDesignSize,
  widgetInterface,
  type WidgetInterfaceEdit,
} from '@root/middleware/shared/utils/hmi/designer/widget-design'
import { widgetOverflow } from '@root/middleware/shared/utils/hmi/designer/widget-overflow'
import { HMI_DEVICE_PRESETS, hmiDevicePreset } from '@root/middleware/shared/utils/hmi/device-presets'
import { lastOf } from '@root/middleware/shared/utils/hmi/last-of'
import {
  type HmiBlockPins,
  hmiLibraryBlocks,
  hmiPlcListing,
  hmiVariablesBelow,
} from '@root/middleware/shared/utils/hmi/plc-variables'
import { defaultHmiSettings, HMI_BUILTIN_THEMES } from '@root/middleware/shared/utils/hmi/settings'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { HmiCodeEditor } from '../code-editor'
import { type CanvasActions, type CanvasMode, DesignerCanvas } from './canvas'
import { type InspectorActions, PropertiesCard, WidgetCard } from './inspector'
import { Outline } from './outline'
import { SidePanel, type SidePanelTab, VariableList, WidgetPalette } from './palette'
import {
  CANVAS_AREA_CLASS,
  CanvasBackdrop,
  CanvasControls,
  DesignerSelect,
  PlacementNotice,
  PreviewLoading,
  PreviewNotice,
} from './parts'
import { previewProgress } from './preview-progress'
import { usePreviewSession } from './use-preview-session'
import { WidgetInterfacePanel } from './widget-interface'
import { WidgetVariablesTable } from './widget-variables'

const EMPTY_CATALOG: HmiWidgetCatalog = { widgets: new Map(), colors: [] }
const NO_WIDGET_BLOCKS: HmiPreviewRequest['widgets'] = []
const REBUILD_DELAY_MS = 300
/** How long the build of an edit the preview already shows waits for the next edit, so it does not slow them down. */
const BACKGROUND_REBUILD_DELAY_MS = 1500
const NOTICE_MS = 3000
/** The theme picker's value for a screen without its own theme. */
const DEFAULT_THEME = '__default__'
/** Canvas room the fit zoom leaves for the properties card and the device picker. */
const FIT_RESERVE = { width: 340, height: 64 }
const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3]
const same = (a: string, b: string): boolean => a.toUpperCase() === b.toUpperCase()

/** In-app copy of the last copied elements, for when the system clipboard cannot be read. */
let lastCopied: DesignerClipboard | null = null

/** Elements on the system clipboard; null when it holds anything else or cannot be read. */
async function readClipboard(): Promise<DesignerClipboard | null> {
  try {
    const text = await navigator.clipboard?.readText()
    return text ? parseDesignerClipboard(JSON.parse(text)) : null
  } catch {
    return null
  }
}

/** The PLC's library archives, loaded once per editor; null until they are. */
function usePlcLibraries(): readonly HmiLibraryArchive[] | null {
  const source = usePlatform().stlibSource
  const [libraries, setLibraries] = useState<readonly HmiLibraryArchive[] | null>(null)
  useEffect(() => {
    let live = true
    loadHmiPlcLibraries(source).then(
      (loaded) => live && setLibraries(loaded),
      (error: unknown) => {
        console.warn('[hmi] PLC libraries could not be listed:', error)
        if (live) setLibraries([])
      },
    )
    return () => {
      live = false
    }
  }, [source])
  return libraries
}

/** What a preview request of the project's HMI carries. */
export type ProjectPreviewRequest = Omit<HmiPreviewRequest, 'widgetPreview'>

/**
 * What every preview request carries: the project's HMI and what screens may refer to. `ready` is false until the PLC's
 * libraries are loaded, which give the pins of library blocks; a preview waits for them.
 */
export function useProjectRequest(): {
  request: ProjectPreviewRequest
  ready: boolean
  /** The blocks and structures of the project's PLC libraries. */
  libraryBlocks: ReadonlyMap<string, HmiBlockPins>
} {
  const hmi = useOpenPLCStore((s) => s.project.data.hmi)
  const libraries = useProjectLibraryNames()
  const installedPlcLibraries = usePlcLibraries()
  const plcLibraries = useMemo(
    () =>
      installedPlcLibraries === null
        ? null
        : installedPlcLibraries.filter((library) => libraries.includes(library.name)),
    [installedPlcLibraries, libraries],
  )
  const remoteDevices = useOpenPLCStore((s) => s.project.data.remoteDevices)
  const pous = useOpenPLCStore((s) => s.project.data.pous)
  const dataTypes = useOpenPLCStore((s) => s.project.data.dataTypes)
  const configurations = useOpenPLCStore((s) => s.project.data.configurations)
  const globalVariableLists = useOpenPLCStore((s) => s.project.data.globalVariableLists)
  const libraryBlocks = useMemo(() => hmiLibraryBlocks(plcLibraries ?? []), [plcLibraries])
  const { variables: plcVariables, cuts: plcCuts } = useMemo(
    () => hmiPlcListing({ pous, configurations, globalVariableLists, dataTypes }, libraryBlocks),
    [pous, configurations, globalVariableLists, dataTypes, libraryBlocks],
  )
  const projectNames = useMemo(() => [...pous.map((p) => p.name), ...dataTypes.map((d) => d.name)], [pous, dataTypes])
  const aliasIndex = useOpenPLCStore((s) => s.projectActions.getAliasIndex())
  const plcDeclarations = useMemo(
    () => hmiPlcDeclarations({ pous, dataTypes, configurations, globalVariableLists, remoteDevices }, aliasIndex),
    [pous, dataTypes, configurations, globalVariableLists, remoteDevices, aliasIndex],
  )
  const request = useMemo(
    () => ({
      screens: hmi?.screens ?? [],
      widgets: hmi?.widgets ?? [],
      settings: hmi?.settings ?? defaultHmiSettings(),
      plcVariables,
      plcCuts,
      plcDeclarations,
      projectNames,
      libraries,
    }),
    [hmi, plcVariables, plcCuts, plcDeclarations, projectNames, libraries],
  )
  return { request, ready: plcLibraries !== null, libraryBlocks }
}

/** The project's widget catalogue; the last good one stays while widget blocks do not compile. */
function useCatalog(
  widgets: HmiPreviewRequest['widgets'],
  libraries: HmiPreviewRequest['libraries'],
  types: string,
): HmiCatalogResult {
  const port = useHmiPreview()
  const [result, setResult] = useState<HmiCatalogResult>({ catalog: EMPTY_CATALOG, errors: [] })
  useEffect(() => {
    if (!port) return
    let live = true
    void port.catalog(widgets, libraries, types).then((next) => {
      if (!live) return
      setResult((previous) =>
        next.errors.length > 0 && previous.catalog.widgets.size > next.catalog.widgets.size
          ? { catalog: previous.catalog, errors: next.errors }
          : next,
      )
    })
    return () => {
      live = false
    }
  }, [port, widgets, libraries, types])
  return result
}

const THUMBNAIL_SCALE = 2
const THUMBNAIL_DELAY_MS = 800

function thumbnailUrl(thumbnail: HmiThumbnail): string {
  const canvas = document.createElement('canvas')
  canvas.width = thumbnail.width
  canvas.height = thumbnail.height
  canvas.getContext('2d')?.putImageData(new ImageData(thumbnail.rgba, thumbnail.width, thumbnail.height), 0, 0)
  return canvas.toDataURL()
}

/** Palette thumbnails as image URLs, and natural sizes in logical units, by upper-case widget name. */
interface PaletteThumbnails {
  urls: ReadonlyMap<string, string>
  naturals: ReadonlyMap<string, { width: number; height: number }>
}

/** The palette's thumbnails, redrawn a moment after the widget blocks change. */
function useThumbnails(request: HmiPreviewRequest, types: string): PaletteThumbnails {
  const port = useHmiPreview()
  const [thumbnails, setThumbnails] = useState<PaletteThumbnails>({ urls: new Map(), naturals: new Map() })
  const { widgets, settings, projectNames, libraries } = request
  useEffect(() => {
    if (!port) return
    let live = true
    const timer = setTimeout(() => {
      const sources = { widgets, settings, projectNames, libraries, plcDeclarations: types }
      void port.thumbnails(sources, THUMBNAIL_SCALE).then((result) => {
        if (live && result.thumbnails.length > 0)
          setThumbnails({
            urls: new Map(result.thumbnails.map((t) => [t.widget.toUpperCase(), thumbnailUrl(t)])),
            naturals: new Map(result.thumbnails.map((t) => [t.widget.toUpperCase(), t.natural])),
          })
      })
    }, THUMBNAIL_DELAY_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [port, widgets, settings, projectNames, libraries, types])
  return thumbnails
}

/**
 * Zoom that fits a device into the area around the canvas, and the ref that names that area. A hidden or unmounted
 * area keeps the last zoom.
 */
function useFitZoom(width: number, height: number): [number, (element: HTMLDivElement | null) => void] {
  const [fit, setFit] = useState(1)
  const [area, setArea] = useState<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!area) return
    const measure = () => {
      const room = { width: area.clientWidth - FIT_RESERVE.width, height: area.clientHeight - FIT_RESERVE.height - 24 }
      if (room.width <= 0 || room.height <= 0) return
      setFit(Math.max(0.1, Math.min(room.width / width, room.height / height)))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(area)
    return () => observer.disconnect()
  }, [area, width, height])
  return [fit, setArea]
}

/** `errors` without repeats: the catalogue and the build both report a library that cannot be used. */
function distinctDiagnostics(errors: readonly HmiDiagnostic[]): HmiDiagnostic[] {
  const seen = new Set<string>()
  return errors.filter((e) => {
    const key = `${e.file}\u0000${e.line ?? ''}\u0000${e.message}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function Diagnostics(props: { errors: readonly HmiDiagnostic[] }) {
  if (props.errors.length === 0) return null
  return (
    <ul
      className='max-h-28 overflow-y-auto border-t border-red-200 bg-red-50 px-3 py-1 dark:border-red-900 dark:bg-red-950'
      data-testid='hmi-errors'
    >
      {props.errors.map((e, i) => (
        <li key={i} className='font-caption text-xs text-red-700 dark:text-red-300'>
          {e.file}
          {e.line !== undefined ? `:${e.line}` : ''}: {e.message}
        </li>
      ))}
    </ul>
  )
}

function Notices(props: { warnings: readonly HmiDiagnostic[] }) {
  if (props.warnings.length === 0) return null
  return (
    <ul
      className='max-h-20 overflow-y-auto border-t border-amber-200 bg-amber-50 px-3 py-1 dark:border-amber-900 dark:bg-amber-950'
      data-testid='hmi-warnings'
    >
      {props.warnings.map((w, i) => (
        <li key={i} className='font-caption text-xs text-amber-800 dark:text-amber-300'>
          {w.message}
        </li>
      ))}
    </ul>
  )
}

/** How long typed code rests before what is derived from it is worked out again. */
const CODE_SETTLE_MS = 300

/** `value` once it has stayed the same for `delayMs`; with no delay, `value` itself. */
function useSettled<T>(value: T, delayMs: number): T {
  const [settled, setSettled] = useState(value)
  useEffect(() => {
    if (delayMs === 0) {
      setSettled(value)
      return
    }
    const timer = setTimeout(() => setSettled(value), delayMs)
    return () => clearTimeout(timer)
  }, [value, delayMs])
  return delayMs === 0 ? value : settled
}

export function HmiScreenDesigner({ name }: { name: string }) {
  return <BlockDesigner name={name} kind='screen' />
}

/**
 * The designer of a screen, or of a widget block made of parts: that one is edited as a screen whose diagram holds
 * the parts (`toWidgetDesign`), and every edit is written back to the block (`fromWidgetDesign`).
 */
function BlockDesigner({ name, kind }: { name: string; kind: 'screen' | 'widget' }) {
  const entry = useOpenPLCStore((s) => hmiDesignerEntry(s, kind, name))
  // Typed code is parsed once it rests: parsing half-typed code on every key holds the editor back.
  const settle = entry.view === 'code' ? CODE_SETTLE_MS : 0
  const stored = useSettled(
    useOpenPLCStore(
      (s) =>
        (kind === 'screen' ? s.project.data.hmi?.screens : s.project.data.hmi?.widgets)?.find((f) => same(f.name, name))
          ?.source ?? '',
    ),
    settle,
  )
  const actions = useOpenPLCStore((s) => s.hmiDesignerActions)
  const variablesCollapsed = useOpenPLCStore((s) => s.hmiVariablesCollapsed)
  const debugging = useOpenPLCStore((s) => s.workspace.isDebuggerVisible)
  const widgetBlocks = useSettled(
    useOpenPLCStore((s) => s.project.data.hmi?.widgets),
    settle,
  )
  const libraryNames = useProjectLibraryNames()
  const liveRequest = useProjectRequest()
  // The PLC declarations: the catalogue takes its types from the text the build takes them from.
  const dataTypes = liveRequest.request.plcDeclarations ?? ''
  const { catalog, errors: catalogErrors } = useCatalog(widgetBlocks ?? NO_WIDGET_BLOCKS, libraryNames, dataTypes)
  const targetCapabilities = useTargetCapabilities()
  const isWidget = useCallback((type: string) => catalog.widgets.has(type.toUpperCase()), [catalog])
  const source = useMemo(
    () => (kind === 'widget' ? toWidgetDesign(stored, isWidget) : stored),
    [kind, stored, isWidget],
  )
  const screenName = kind === 'widget' ? widgetDesignScreen(name) : name
  const settledRequest = useSettled(liveRequest.request, settle)
  const projectRequest = useMemo(
    () => ({ request: settledRequest, ready: liveRequest.ready }),
    [settledRequest, liveRequest.ready],
  )
  const { ready } = projectRequest
  const thumbnails = useThumbnails(projectRequest.request, dataTypes)
  const request = useMemo(
    () =>
      kind === 'widget'
        ? { ...projectRequest.request, screens: [...projectRequest.request.screens, { name: screenName, source }] }
        : projectRequest.request,
    [kind, projectRequest.request, screenName, source],
  )
  const ownVariables = useMemo(() => (kind === 'widget' ? widgetInterface(stored) : null), [kind, stored])
  const projectTypes = useOpenPLCStore((s) => s.project.data.dataTypes)
  const projectPous = useOpenPLCStore((s) => s.project.data.pous)
  const ownBindable = useMemo(
    () =>
      ownVariables
        ? hmiVariablesBelow(ownVariables, { dataTypes: projectTypes, pous: projectPous }, liveRequest.libraryBlocks)
        : null,
    [ownVariables, projectTypes, projectPous, liveRequest.libraryBlocks],
  )
  const bindable = ownBindable ?? request.plcVariables

  const parsed = useMemo(() => parseDesignerBlock(source, isWidget), [source, isWidget])
  const fallback = useMemo(
    () => (!parsed.ok && entry.lastValidSource ? parseDesignerBlock(entry.lastValidSource, isWidget) : null),
    [parsed.ok, entry.lastValidSource, isWidget],
  )
  const model: DesignerModel | null = parsed.ok ? parsed.model : fallback?.ok ? fallback.model : null
  useEffect(() => {
    if (parsed.ok && entry.lastValidSource !== source) actions.setLastValidSource(kind, name, source)
  }, [parsed.ok, source, entry.lastValidSource, actions, name, kind])
  const locked = !parsed.ok || debugging

  const widgetSize = useMemo(() => (kind === 'widget' ? widgetDesignSize(stored) : null), [kind, stored])
  const device = useMemo(
    () =>
      kind === 'widget'
        ? { id: 'widget', label: 'Widget', density: 2, ...(widgetSize ?? WIDGET_SIZE_DEFAULT) }
        : hmiDevicePreset(entry.device),
    [kind, widgetSize, entry.device],
  )
  const [mode, setMode] = useState<CanvasMode>('design')
  const [panel, setPanel] = useState<SidePanelTab>('widgets')
  const [filter, setFilter] = useState('')
  const [reveal, setReveal] = useState<{ line: number; key: number } | undefined>(undefined)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [fit, area] = useFitZoom(device.width, device.height)
  const zoom = entry.zoom ?? fit
  const preview = usePreviewSession({
    request: ready ? request : null,
    screen: screenName,
    device,
    design: mode === 'design',
    framePeriodMs: request.settings.framePeriodMs,
    canvas,
    model: parsed.ok ? parsed.model : null,
    source,
    catalog,
  })
  const elements = useMemo(
    () => (model && preview.built ? canvasElements(preview.bounds, preview.built.elementIds, screenName, model) : []),
    [model, preview.built, preview.bounds, screenName],
  )
  const records = useMemo(
    () => designRecords(preview.bounds, preview.built?.elementIds ?? [], screenName),
    [preview.built, preview.bounds, screenName],
  )

  const rebuildTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const { rebuild: rebuildPreview, showsSource } = preview
  const scheduleRebuild = useCallback(
    (stale = false) => {
      if (rebuildTimer.current) clearTimeout(rebuildTimer.current)
      const delay = !stale && showsSource() ? BACKGROUND_REBUILD_DELAY_MS : REBUILD_DELAY_MS
      rebuildTimer.current = setTimeout(() => rebuildPreview(stale), delay)
    },
    [rebuildPreview, showsSource],
  )
  useEffect(() => () => void (rebuildTimer.current && clearTimeout(rebuildTimer.current)), [])
  const builtSource = useRef(source)
  useEffect(() => {
    if (entry.view !== 'design' || !parsed.ok || builtSource.current === source) return
    builtSource.current = source
    scheduleRebuild()
  }, [entry.view, parsed.ok, source, scheduleRebuild])
  // A widget's own edits reach its preview as the screen that shows its drawing: only the other blocks count here.
  const libraryWidgets = useMemo(
    () =>
      request.widgets
        .filter((w) => kind !== 'widget' || !same(w.name, name))
        .map((w) => `${w.name}\n${w.source}`)
        .join('\0'),
    [request.widgets, kind, name],
  )
  const builtLibrary = useRef({ widgets: libraryWidgets, settings: request.settings })
  useEffect(() => {
    if (builtLibrary.current.widgets === libraryWidgets && builtLibrary.current.settings === request.settings) return
    builtLibrary.current = { widgets: libraryWidgets, settings: request.settings }
    scheduleRebuild(true)
  }, [libraryWidgets, request.settings, scheduleRebuild])

  const [notice, setNotice] = useState(false)
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const showNotice = useCallback(() => {
    setNotice(true)
    if (noticeTimer.current) clearTimeout(noticeTimer.current)
    noticeTimer.current = setTimeout(() => setNotice(false), NOTICE_MS)
  }, [])
  useEffect(() => () => void (noticeTimer.current && clearTimeout(noticeTimer.current)), [])
  const [placement, setPlacement] = useState({ visible: false, text: '' })
  const placementTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const refusePlacement = useCallback((text: string) => {
    setPlacement({ visible: true, text })
    if (placementTimer.current) clearTimeout(placementTimer.current)
    placementTimer.current = setTimeout(() => setPlacement((p) => ({ ...p, visible: false })), NOTICE_MS)
  }, [])
  useEffect(() => () => void (placementTimer.current && clearTimeout(placementTimer.current)), [])
  /** Shows why a placement under `parent` is refused; true when it is. */
  const refused = (types: readonly string[], parent: string | null): boolean => {
    const why = placementRefusal(catalog, types, parent)
    if (why !== null) refusePlacement(why)
    return why !== null
  }
  const setPreviewMode = useCallback(
    (on: boolean) => {
      setMode(on ? 'run' : 'design')
      if (on) showNotice()
      else {
        if (noticeTimer.current) clearTimeout(noticeTimer.current)
        setNotice(false)
      }
    },
    [showNotice],
  )

  const apply = useCallback(
    (result: DesignerEdit, options: { rebuild: boolean; merge?: string } = { rebuild: true }): boolean => {
      if (!result.ok) {
        toast({ title: 'Not changed', description: result.message, variant: 'fail' })
        return false
      }
      const text =
        kind === 'widget' ? fromWidgetDesign(result.source, name, blockBase(stored), isWidget) : result.source
      if (text === null) {
        toast({ title: 'Not changed', description: 'The widget block does not parse.', variant: 'fail' })
        return false
      }
      if (!options.rebuild) builtSource.current = result.source
      actions.applySource(kind, name, text, options.merge ? { key: options.merge, at: Date.now() } : undefined)
      return true
    },
    [actions, name, kind, stored, isWidget],
  )

  const createHmiFile = useOpenPLCStore((s) => s.hmiActions.create)
  const groupSelection = (widget: string): boolean => {
    if (!model) return false
    const result = groupIntoWidget(source, model, catalog, entry.selection, widget, request.plcVariables)
    if (!result.ok) {
      toast({ title: 'Not grouped', description: result.message, variant: 'fail' })
      return false
    }
    // The size is taken in the diagram's own units, as the parts are placed, with the pipes that went along.
    const diagram = diagramOf(model, catalog, result.parts[0])
    const frame = (diagram && records.frames.get(diagram.name.toUpperCase())) ?? { x: 0, y: 0, scale: 1 }
    const isPart = (element: string) => result.parts.some((p) => same(p, element))
    const isPipe = (element: string) =>
      widgetIsA(catalog, model.elements.find((e) => same(e.name, element))?.type ?? '', 'HmiPipe')
    const corners = elements
      .filter((e) => isPart(e.name) && !isPipe(e.name))
      .flatMap(({ box }) => [
        { x: box.x, y: box.y },
        { x: box.x + box.width, y: box.y + box.height },
      ])
      .map((p) => toDesign(frame, p))
    const reach = [
      ...corners,
      ...result.parts.flatMap((p) => records.routes.get(p.toUpperCase()) ?? []).map((p) => toDesign(frame, p)),
    ]
    const left = Math.min(...corners.map((p) => p.x))
    const top = Math.min(...corners.map((p) => p.y))
    const sized =
      corners.length === 0
        ? result.widget
        : setWidgetDesignSize(result.widget, {
            width: Math.ceil(Math.max(...reach.map((p) => p.x)) - left),
            height: Math.ceil(Math.max(...reach.map((p) => p.y)) - top),
          })
    const created = createHmiFile('widget', widget, { source: sized, background: true })
    if (!created.ok) {
      toast({ title: 'Not grouped', description: created.message ?? `${widget} cannot be created`, variant: 'fail' })
      return false
    }
    actions.applySource(kind, name, result.screen)
    actions.select(kind, name, [result.instance])
    return true
  }

  const editInterface = (edit: WidgetInterfaceEdit): boolean => {
    if (!edit.ok) {
      toast({ title: 'Not changed', description: edit.message, variant: 'fail' })
      return false
    }
    actions.applySource(kind, name, edit.source)
    return true
  }

  const select = useCallback(
    (names: string[]) =>
      actions.select(kind, name, kind === 'widget' ? names.filter((n) => !same(n, WIDGET_DESIGN_AREA)) : names),
    [actions, name, kind],
  )
  const modelNow = useRef(model)
  modelNow.current = model
  useEffect(() => {
    const current = modelNow.current
    if (!current || entry.selection.length === 0) return
    actions.expandLayers(
      kind,
      name,
      entry.selection.flatMap((s) => ancestors(current, s)),
    )
  }, [entry.selection, actions, name, kind])
  // The first element selected is the one the card edits and the canvas gives its handles.
  const primary = entry.selection.find((s) => model?.elements.some((e) => same(e.name, s)))
  const selected = (primary !== undefined && model?.elements.find((e) => same(e.name, primary))) || null

  const inspectorActions: InspectorActions = {
    setProperty: (element, property, value) => {
      if (!model) return
      const pipe = model.elements.find((e) => same(e.name, element) && widgetIsA(catalog, e.type, 'HmiPipe'))
      if (pipe && value !== null && same(property, 'Points')) {
        // A pipe that has a shape gets it again in as many points as it now offers.
        const count = Math.min(MAX_POINTS, Math.max(MIN_POINTS, Math.round(Number(value)) || MIN_POINTS))
        const diagram = diagramOf(model, catalog, pipe.name)
        const frame = diagram ? records.frames.get(diagram.name.toUpperCase()) : undefined
        const route = frame ? (records.routes.get(pipe.name.toUpperCase()) ?? []).map((q) => toDesign(frame, q)) : []
        const points = bendsOf(pipe).length > 0 ? spreadPoints(route, count) : []
        const entries: Array<readonly [string, string]> = [['Points', String(count)]]
        if (points.length > 0) entries.push(['Path', stString(formatPath(points))])
        apply(setProperties(source, model, element, entries, isWidget))
        return
      }
      if (value === null) {
        apply(removeProperty(source, model, element, property))
        return
      }
      const live = preview.setLive(screenName, element, property, value)
      apply(setProperty(source, model, element, property, value), { rebuild: !live, merge: `${element}.${property}` })
    },
    bind: (element, property, variable) => model && apply(setBinding(source, model, element, property, variable)),
    setEvent: (element, event, code) => model && apply(setEvent(source, model, element, event, code)),
    setStates: (element, changes) => {
      if (!model) return
      let edit: DesignerEdit = { ok: true, source }
      let current = model
      const step = (change: (text: string, parsed: DesignerModel) => DesignerEdit): boolean => {
        if (!edit.ok) return false
        edit = change(edit.source, current)
        const parsed = edit.ok ? parseDesignerBlock(edit.source, isWidget) : null
        if (parsed?.ok) current = parsed.model
        return edit.ok && parsed?.ok === true
      }
      for (const { property, states } of changes) {
        const had = current.states.find((s) => same(s.element, element) && same(s.property, property))
        // Without its states the property keeps the value it had outside them.
        const target = current.elements.find((e) => same(e.name, element))
        const written = target?.props.find((p) => same(p.name, property))?.value
        const byDefault = catalog.widgets
          .get(target?.type.toUpperCase() ?? '')
          ?.properties.find((p) => same(p.name, property))?.defaultValue
        const keeps = had !== undefined && had.otherwise.trim() !== (written ?? byDefault ?? '').trim()
        if (
          states === null &&
          had &&
          keeps &&
          !step((text, m) => setProperty(text, m, element, property, had.otherwise))
        )
          break
        if (!step((text, m) => setStates(text, m, element, property, states))) break
      }
      apply(edit)
    },
    rename: (element, newName) => {
      if (!model || newName === element) return
      const refers = (type: string, property: string) =>
        catalog.widgets
          .get(type.toUpperCase())
          ?.properties.some((p) => same(p.name, property) && p.kind === 'elementRef') ?? false
      if (apply(renameElement(source, model, element, newName, { refersToElement: refers }))) select([newName])
    },
    remove: (element) => {
      if (model && apply(deleteElements(source, model, withTheirPipes(model, catalog, [element])))) select([])
    },
    removeSeries: (element, index) => {
      const target = model?.elements.find((e) => same(e.name, element))
      const info = target ? catalog.widgets.get(target.type.toUpperCase()) : undefined
      const series = info?.series
      if (!model || !target || !series) return
      const fallback = Number.parseInt(info.properties.find((p) => same(p.name, series.count))?.defaultValue ?? '1', 10)
      const defaultOf = (property: string) => info.properties.find((p) => same(p.name, property))?.defaultValue
      apply(
        removeSeries(source, model, element, series, seriesCount(target, series, fallback), index, isWidget, defaultOf),
      )
    },
  }

  const stackView = (shown: DesignerModel): StackView => ({
    model: shown,
    catalog,
    boxes: elements,
    screen: { width: device.width, height: device.height },
  })

  const setLiveAndCommit = (element: string, entries: Array<[string, string]>, commit: boolean) => {
    if (!model) return
    const live = entries
      .map(([property, value]) => preview.setLive(screenName, element, property, value))
      .every(Boolean)
    if (commit) apply(setProperties(source, model, element, entries, isWidget), { rebuild: !live })
  }

  /** A widget's parts stay inside its drawing: `at` moved so a box of this size does not reach past it. */
  const inside = (at: { x: number; y: number }, size: { width: number; height: number }) =>
    kind !== 'widget'
      ? at
      : {
          x: Math.max(0, Math.min(at.x, device.width - size.width)),
          y: Math.max(0, Math.min(at.y, device.height - size.height)),
        }
  const boxOf = (element: string) => elements.find((e) => same(e.name, element))?.box
  /** How far the widget's parts reach, which its drawing cannot be smaller than. */
  const partsReach = () => {
    const boxes = elements.filter((e) => !same(e.name, WIDGET_DESIGN_AREA)).map((e) => e.box)
    return {
      width: Math.ceil(Math.max(0, ...boxes.map((b) => b.x + b.width))),
      height: Math.ceil(Math.max(0, ...boxes.map((b) => b.y + b.height))),
    }
  }

  const canvasActions: CanvasActions = {
    select,
    add: (type, target: DropTarget, dropped) => {
      if (!model || refused([type], target.parent)) return
      const at = dropped && inside(dropped, thumbnails.naturals.get(type.toUpperCase()) ?? { width: 0, height: 0 })
      const props: Array<[string, string]> = at
        ? [
            ['X', String(at.x)],
            ['Y', String(at.y)],
          ]
        : placementProperties(stackView(model), target.parent, type, thumbnails.naturals.get(type.toUpperCase()))
      const result = addElement(source, model, { type, parent: target.parent, before: target.before, props })
      if (apply(result) && result.ok && result.name) select([result.name])
    },
    move: (element, target) => {
      const type = model?.elements.find((e) => same(e.name, element))?.type
      if (!model || type === undefined || refused([type], target.parent)) return
      apply(moveSized(stackView(model), source, element, target.parent, target.before, isWidget))
    },
    bindMain: (element, variable) => {
      const target = model?.elements.find((e) => same(e.name, element))
      const type = target?.type
      const info = type ? catalog.widgets.get(type.toUpperCase()) : undefined
      const main = info?.main
      const plcVariable = bindable.find((v) => same(v.path, variable))
      const input =
        info && plcVariable && (plcVariable.struct || !main)
          ? bindableInputs(
              info,
              (block) => !same(block, COMPOSITE_BASE) && widgetIsA(catalog, block, COMPOSITE_BASE),
            ).find((p) => inputAccepts(p, plcVariable))
          : undefined
      if (input && model) {
        apply(setBinding(source, model, element, input.name, variable))
        return
      }
      if (plcVariable?.struct) {
        toast({ title: 'Not wired', description: `${element} takes no ${plcVariable.type}`, variant: 'warn' })
        return
      }
      if (plcVariable?.source && info && model && target) {
        const input = hmiSourceForDrop(
          info,
          plcVariable,
          (name) => hmiTextLiteral(target.props.find((p) => same(p.name, name))?.value) ?? '',
        )
        if (input === null) {
          toast({
            title: 'Not wired',
            description: `${element} shows no ${plcVariable.type}`,
            variant: 'warn',
          })
          return
        }
        apply(setProperty(source, model, element, input, hmiSourceLiteral(plcVariable.path)))
        return
      }
      const refusal = info
        ? bindRefusal(element, info, variable, plcVariable)
        : `${element} has no input a variable can show`
      if (!model || !info || !main || refusal !== null) {
        toast({ title: 'Not wired', description: refusal ?? `${element} cannot be wired`, variant: 'warn' })
        return
      }
      const momentary = info.momentary
      if (!momentary) {
        apply(setBinding(source, model, element, main.name, variable))
        return
      }
      const current = model.events.find((e) => same(e.element, element) && same(e.event, momentary.changed))?.code
      const whilePressed = momentaryOf(current ?? '', element, momentary)?.whilePressed ?? true
      apply(
        setEvent(
          source,
          model,
          element,
          momentary.changed,
          momentaryCode(element, momentary, { variable, whilePressed }),
        ),
      )
    },
    resize: (element, asked, commit) => {
      if (!model) return
      const box = kind === 'widget' ? boxOf(element) : undefined
      const size = box
        ? {
            ...(asked.width === undefined ? {} : { width: Math.min(asked.width, device.width - box.x) }),
            ...(asked.height === undefined ? {} : { height: Math.min(asked.height, device.height - box.y) }),
          }
        : asked
      setLiveAndCommit(element, resizeProperties(stackView(model), element, size), commit)
    },
    place: (element, asked, commit) => {
      const at = inside(asked, boxOf(element) ?? { width: 0, height: 0 })
      setLiveAndCommit(
        element,
        [
          ['X', String(at.x)],
          ['Y', String(at.y)],
        ],
        commit,
      )
    },
    connect: (diagram, from, to) => {
      if (!model) return
      const result = addElement(source, model, { type: 'HmiPipe', parent: diagram, props: pipeProps(from, to) })
      if (apply(result) && result.ok && result.name) select([result.name])
    },
    shape: (pipe, points, commit) => {
      if (!model) return
      const path = stString(formatPath(points))
      const live = pathSetsLive(points) && preview.setLive(screenName, pipe, 'Path', path)
      if (!commit) return
      if (points.length === 0) apply(removeProperty(source, model, pipe, 'Path'), { rebuild: !live })
      else apply(setProperty(source, model, pipe, 'Path', path), { rebuild: !live })
    },
    pointer: preview.pointer,
    blocked: showNotice,
  }

  const addFromPalette = (type: string) => {
    if (!model) return
    canvasActions.add(type, { parent: insertionParent(model, catalog, selected), before: null })
  }

  const shift = (element: string, step: -1 | 1) => {
    if (!model) return
    const target = model.elements.find((e) => same(e.name, element))
    if (!target) return
    const siblings = model.elements.filter(
      (e) => (e.parent ?? '').toUpperCase() === (target.parent ?? '').toUpperCase(),
    )
    const index = siblings.findIndex((e) => same(e.name, element))
    const before = step < 0 ? siblings[index - 1]?.name : siblings[index + 2]?.name
    if (step < 0 && index === 0) return
    if (step > 0 && index === siblings.length - 1) return
    apply(moveElement(source, model, element, target.parent, before ?? null))
  }

  const copy = async (): Promise<DesignerClipboard | null> => {
    if (!model || entry.selection.length === 0) return null
    const clip = copyElements(model, entry.selection)
    if (!clip) return null
    lastCopied = clip
    await navigator.clipboard?.writeText(JSON.stringify(clip)).catch(() => undefined)
    return clip
  }
  const paste = async () => {
    if (!model) return
    const clip = (await readClipboard()) ?? lastCopied
    if (!clip) return
    const parent = insertionParent(model, catalog, selected)
    if (
      refused(
        clip.elements.filter((e) => e.parent === null).map((e) => e.type),
        parent,
      )
    )
      return
    const result = pasteElements(source, model, clip, parent, null)
    if (apply(result) && result.ok && result.names) select(result.names.slice(0, 1))
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const target = e.target
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return
    const command = e.metaKey || e.ctrlKey
    if (mode === 'run') {
      if (e.key === 'Escape') setPreviewMode(false)
      else if (e.key.length === 1) preview.key(e.key.charCodeAt(0))
      else if (e.key === 'Enter') preview.key(13)
      else if (e.key === 'Backspace') preview.key(8)
      return
    }
    if (locked || !model) return
    if ((e.key === 'Delete' || e.key === 'Backspace') && entry.selection.length > 0) {
      e.preventDefault()
      if (apply(deleteElements(source, model, withTheirPipes(model, catalog, entry.selection)))) select([])
    } else if (command && e.key.toLowerCase() === 'c') {
      void copy()
    } else if (command && e.key.toLowerCase() === 'x') {
      void copy().then(
        (clip) =>
          clip && apply(deleteElements(source, model, withTheirPipes(model, catalog, entry.selection))) && select([]),
      )
    } else if (command && e.key.toLowerCase() === 'v') {
      void paste()
    }
  }

  const screens = request.screens.map((s) => s.name)
  const buildErrors = useMemo(
    () => distinctDiagnostics([...catalogErrors, ...preview.errors]),
    [catalogErrors, preview.errors],
  )
  const errors = [
    ...(parsed.ok ? [] : parsed.errors.map((e) => ({ file: name, line: e.line, message: e.message }))),
    ...buildErrors,
  ]

  const showInCode = (element: string) => {
    const target = model?.elements.find((e) => same(e.name, element))
    if (target) setReveal({ line: source.slice(0, target.lines.start).split('\n').length, key: Date.now() })
    actions.setView(kind, name, 'code')
  }
  const zoomTo = (next: number | null) => actions.setZoom(kind, name, next)

  return (
    <div className='flex h-full w-full flex-col gap-2 overflow-hidden' data-testid='hmi-designer' onKeyDown={onKeyDown}>
      <div className='flex h-8 shrink-0 items-center justify-between'>
        <h2 className='truncate font-display text-xl font-bold text-neutral-1000 dark:text-white'>{name}</h2>
        <ViewModeToggle
          display={entry.view === 'design' ? 'table' : 'code'}
          onDisplayChange={(d) => actions.setView(kind, name, d === 'table' ? 'design' : 'code')}
          containerLabel={kind === 'widget' ? 'Widget view' : 'Screen view'}
          tableLabel='Designer'
          codeLabel='Code'
          tableIcon='layout'
        />
      </div>
      {entry.view === 'code' ? (
        <div className='min-h-0 flex-1'>
          <HmiCodeEditor name={name} kind={kind} reveal={reveal} diagnostics={buildErrors} />
        </div>
      ) : (
        <div className='flex min-h-0 flex-1 gap-2'>
          <aside
            className='flex w-60 shrink-0 flex-col overflow-hidden rounded-lg border border-neutral-200 bg-white dark:border-neutral-850 dark:bg-neutral-950'
            onPointerDownCapture={mode === 'run' ? showNotice : undefined}
          >
            <SidePanel
              tab={panel}
              onTab={(t) => {
                setPanel(t)
                setFilter('')
              }}
              filter={filter}
              onFilter={setFilter}
            >
              {panel === 'widgets' && (
                <WidgetPalette
                  catalog={catalog}
                  projectWidgets={new Set(request.widgets.map((w) => w.name.toUpperCase()))}
                  thumbnails={thumbnails.urls}
                  filter={filter}
                  capabilities={targetCapabilities}
                  leftOut={
                    kind === 'widget'
                      ? (info) =>
                          isContainerType(catalog, info.name) ||
                          same(info.name, name) ||
                          (info.sources?.length ?? 0) > 0
                      : undefined
                  }
                  onAdd={addFromPalette}
                  disabled={locked || mode === 'run'}
                />
              )}
              {panel === 'variables' && ownVariables && (
                <WidgetInterfacePanel
                  variables={ownVariables}
                  fields={ownBindable ?? []}
                  filter={filter}
                  disabled={locked || mode === 'run'}
                  onRemove={(variable) => editInterface(removeWidgetVariable(stored, variable))}
                />
              )}
              {panel === 'variables' && !ownVariables && (
                <VariableList
                  variables={request.plcVariables}
                  filter={filter}
                  disabled={locked || mode === 'run'}
                  collapsed={variablesCollapsed}
                  onToggle={actions.toggleVariableNode}
                />
              )}
              {panel === 'layers' && model && (
                <Outline
                  model={model}
                  root={kind === 'widget' ? WIDGET_DESIGN_AREA : null}
                  selection={entry.selection}
                  onSelect={(n, add) => {
                    const others = entry.selection.filter((s) => !same(s, n))
                    select(!add ? [n] : others.length < entry.selection.length ? others : [...entry.selection, n])
                  }}
                  onShift={shift}
                  isContainer={(type) => isContainerType(catalog, type)}
                  collapsed={entry.collapsedLayers}
                  onToggle={(element) => actions.toggleLayer(kind, name, element)}
                />
              )}
            </SidePanel>
          </aside>
          <div
            className={cn('relative min-w-0 flex-1 overflow-hidden', CANVAS_AREA_CLASS)}
            data-testid='hmi-canvas-area'
            data-preview={preview.status}
            data-page={preview.page}
          >
            <CanvasBackdrop id={`hmi-bg-${name}`} />
            <div ref={area} className='absolute inset-0 overflow-auto'>
              <div className='flex min-h-full min-w-fit flex-col items-start gap-2 py-3 pl-14 pr-[280px]'>
                <div
                  className={kind === 'widget' ? 'hidden' : 'flex gap-2'}
                  onPointerDownCapture={mode === 'run' ? showNotice : undefined}
                >
                  <div className='w-48'>
                    <DesignerSelect
                      value={device.id}
                      testId='hmi-device'
                      options={HMI_DEVICE_PRESETS.map((d) => ({
                        value: d.id,
                        label: `${d.label} · ${d.width} × ${d.height}`,
                      }))}
                      onChange={(id) => actions.setDevice(kind, name, id)}
                    />
                  </div>
                  <div className='w-56'>
                    <DesignerSelect
                      value={model?.theme ?? DEFAULT_THEME}
                      testId='hmi-theme'
                      options={[
                        { value: DEFAULT_THEME, label: `Theme: ${request.settings.defaultTheme} (default)` },
                        ...[...HMI_BUILTIN_THEMES, ...request.settings.themes.map((t) => t.name)].map((t) => ({
                          value: t,
                          label: `Theme: ${t}`,
                        })),
                      ]}
                      onChange={(theme) =>
                        model && apply(setTheme(source, model, theme === DEFAULT_THEME ? null : theme))
                      }
                    />
                  </div>
                </div>
                <div className='pt-4'>
                  <DesignerCanvas
                    canvas={canvas}
                    records={records}
                    device={device}
                    zoom={zoom}
                    mode={mode}
                    model={model}
                    catalog={catalog}
                    elements={elements}
                    selection={entry.selection}
                    locked={locked}
                    actions={canvasActions}
                    loading={previewProgress(preview)}
                  />
                </div>
              </div>
            </div>
            {model && selected && mode === 'design' && (
              <PropertiesCard
                key={selected.name}
                model={model}
                element={selected}
                catalog={catalog}
                variables={bindable}
                screens={screens}
                actions={inspectorActions}
                locked={locked}
                onShowInCode={showInCode}
                onGroup={kind === 'screen' ? groupSelection : undefined}
              />
            )}
            {kind === 'widget' && !selected && mode === 'design' && (
              <WidgetCard
                name={name}
                size={widgetSize}
                shown={device}
                locked={locked}
                onSize={(asked) => {
                  const reach = partsReach()
                  const size = {
                    width: Math.max(asked.width, reach.width),
                    height: Math.max(asked.height, reach.height),
                  }
                  actions.applySource(kind, name, setWidgetDesignSize(stored, size))
                }}
              >
                <WidgetVariablesTable source={stored} isWidget={isWidget} disabled={locked} onEdit={editInterface} />
              </WidgetCard>
            )}
            <CanvasControls
              zoom={zoom}
              onZoomIn={() => zoomTo(ZOOM_STEPS.find((z) => z > zoom + 0.01) ?? lastOf(ZOOM_STEPS) ?? 3)}
              onZoomOut={() => zoomTo([...ZOOM_STEPS].reverse().find((z) => z < zoom - 0.01) ?? ZOOM_STEPS[0])}
              onFit={() => zoomTo(null)}
              preview={mode === 'run'}
              onPreview={() => setPreviewMode(mode !== 'run')}
            />
            <PreviewNotice visible={mode === 'run' && notice} />
            <PlacementNotice visible={mode === 'design' && placement.visible} text={placement.text} />
          </div>
        </div>
      )}
      {!parsed.ok && entry.view === 'design' && (
        <p
          className='rounded-md bg-amber-50 px-3 py-1 font-caption text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-300'
          data-testid='hmi-locked-notice'
        >
          The code does not parse: the designer shows the last version that did, and visual edits wait until the code is
          fixed.
        </p>
      )}
      {entry.view === 'design' && <Diagnostics errors={errors} />}
      {entry.view === 'design' && <Notices warnings={distinctDiagnostics(preview.warnings)} />}
    </div>
  )
}

/** Box a widget preview starts from, before the first build gives the block's preferred size. */
const WIDGET_START = { width: 96, height: 96 }
/** Room the widget preview has in its panel, in CSS pixels. */
const WIDGET_PANEL = { width: 332, height: 320 }
const WIDGET_MAX_ZOOM = 8

export function HmiWidgetEditor({ name }: { name: string }) {
  const written = useOpenPLCStore((s) => s.project.data.hmi?.widgets.find((f) => same(f.name, name))?.source ?? '')
  const base = blockBase(written)
  const { request } = useProjectRequest()
  const { catalog } = useCatalog(
    useSettled(request.widgets, CODE_SETTLE_MS),
    request.libraries,
    request.plcDeclarations ?? '',
  )
  const composite = same(base, COMPOSITE_BASE) || widgetIsA(catalog, base, COMPOSITE_BASE)
  const reason = composite ? widgetCodeOnlyReason(written) : null
  const wanted = composite && reason === null ? 'designer' : 'code'
  const [shown, setShown] = useState(wanted)
  const [blurs, setBlurs] = useState(0)
  const host = useRef<HTMLDivElement>(null)
  // The editor is not swapped under a code view that is being typed in: a half-typed header would close it.
  useEffect(() => {
    if (wanted === shown) return
    const focused = document.activeElement
    if (focused && host.current?.contains(focused) && focused.closest('.monaco-editor')) return
    setShown(wanted)
  }, [wanted, shown, blurs])
  return (
    <div ref={host} className='contents' onBlur={() => setTimeout(() => setBlurs((n) => n + 1))}>
      {shown === 'designer' ? (
        <BlockDesigner name={name} kind='widget' />
      ) : (
        <WidgetCodeEditor name={name} note={reason} />
      )}
    </div>
  )
}

function WidgetCodeEditor({ name, note }: { name: string; note: string | null }) {
  const { request, ready } = useProjectRequest()
  const widgetRequest = useMemo(() => ({ ...request, widgetPreview: name }), [request, name])
  const [box, setBox] = useState(WIDGET_START)
  const zoom = Math.min(
    WIDGET_MAX_ZOOM,
    WIDGET_PANEL.width / (box.width + 2 * WIDGET_PREVIEW_MARGIN),
    WIDGET_PANEL.height / (box.height + 2 * WIDGET_PREVIEW_MARGIN),
  )
  const device = useMemo(
    () => ({
      id: 'widget',
      label: 'Widget',
      width: box.width + 2 * WIDGET_PREVIEW_MARGIN,
      height: box.height + 2 * WIDGET_PREVIEW_MARGIN,
      density: Math.max(1, Math.ceil(zoom)),
    }),
    [box.width, box.height, zoom],
  )
  const canvas = useRef<HTMLCanvasElement>(null)
  const preview = usePreviewSession({
    request: ready ? widgetRequest : null,
    screen: WIDGET_PREVIEW_SCREEN,
    device,
    design: false,
    framePeriodMs: request.settings.framePeriodMs,
    canvas,
  })
  const progress = previewProgress(preview)
  const widgetId = preview.built?.elementIds.find(
    (e) => same(e.screen, WIDGET_PREVIEW_SCREEN) && same(e.element, WIDGET_PREVIEW_ELEMENT),
  )?.id
  const shown = widgetId === undefined ? undefined : preview.bounds.find((b) => b.id === widgetId)
  useEffect(() => {
    if (shown && shown.width > 0 && shown.height > 0 && (shown.width !== box.width || shown.height !== box.height))
      setBox({ width: shown.width, height: shown.height })
  }, [shown, box.width, box.height])
  const overflow = shown ? widgetOverflow(preview.drawn, shown) : null
  const toPreview = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    return { x: (e.clientX - r.left) / zoom, y: (e.clientY - r.top) / zoom }
  }
  return (
    <div className='flex h-full w-full flex-col gap-2 overflow-hidden' data-testid='hmi-widget-editor'>
      <div className='flex h-8 shrink-0 items-center justify-between gap-2'>
        <h2 className='truncate font-display text-xl font-bold text-neutral-1000 dark:text-white'>{name}</h2>
        <button
          type='button'
          title='Preview (Ctrl/Cmd+Enter)'
          data-testid='hmi-preview-button'
          onClick={() => preview.rebuild()}
          className='flex h-7 items-center gap-2 rounded-md bg-brand px-2.5 font-caption text-xs font-semibold text-white hover:bg-brand-medium-dark'
        >
          <svg width='11' height='11' viewBox='0 0 24 24' className='fill-white' aria-hidden='true'>
            <path d='M7 4v16l13-8z' />
          </svg>
          Preview
          <span className='font-medium opacity-80'>⌘↵</span>
        </button>
      </div>
      {note !== null && (
        <p className='font-caption text-xs text-neutral-700 dark:text-neutral-400' data-testid='hmi-widget-code-note'>
          {note}
        </p>
      )}
      <div className='flex min-h-0 flex-1 gap-2'>
        <div className='min-w-0 flex-1'>
          <HmiCodeEditor name={name} kind='widget' onPreview={() => preview.rebuild()} diagnostics={preview.errors} />
        </div>
        <div
          className={cn(
            'relative flex w-[380px] shrink-0 flex-col items-center gap-3 overflow-auto p-6',
            CANVAS_AREA_CLASS,
          )}
          data-testid='hmi-canvas-area'
          data-preview={preview.status}
        >
          <CanvasBackdrop id={`hmi-widget-bg-${name}`} />
          <div className='box relative shrink-0 rounded-lg'>
            <div className='relative shrink-0' style={{ width: device.width * zoom, height: device.height * zoom }}>
              <canvas
                ref={canvas}
                data-testid='hmi-widget-canvas'
                className='rounded-lg'
                style={{ width: device.width * zoom, height: device.height * zoom }}
                onPointerDown={(e) => {
                  const p = toPreview(e)
                  preview.pointer('down', p.x, p.y)
                }}
                onPointerUp={(e) => {
                  const p = toPreview(e)
                  preview.pointer('up', p.x, p.y)
                }}
              />
              {shown && (
                <div
                  className='border-brand/70 pointer-events-none absolute border border-dashed'
                  data-testid='hmi-widget-box'
                  title={`${shown.width} × ${shown.height}`}
                  style={{
                    left: shown.x * zoom,
                    top: shown.y * zoom,
                    width: shown.width * zoom,
                    height: shown.height * zoom,
                  }}
                />
              )}
              {progress && <PreviewLoading step={progress.step} dimmed={progress.dimmed} />}
            </div>
          </div>
          {overflow && (
            <p
              className='relative rounded-md bg-amber-50 px-3 py-1 font-caption text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-300'
              data-testid='hmi-widget-overflow'
            >
              {name} draws outside its box ({overflow}). Draw from Left, Top, Width and Height: in a screen, drawing
              outside the box covers other elements.
            </p>
          )}
        </div>
      </div>
      <Notices warnings={distinctDiagnostics(preview.warnings)} />
    </div>
  )
}
