/**
 * The selected element's properties by group: data, style, layout and actions. Each property shows its value as written
 * or the widget's default, and an edit goes back as ST text; an empty field removes the property.
 */
import { ToggleSwitch } from '@root/frontend/components/_atoms/toggle-switch'
import { cn } from '@root/frontend/utils/cn'
import type {
  HmiPlcVariable,
  HmiWidgetCatalog,
  HmiWidgetInfo,
  HmiWidgetProperty,
} from '@root/middleware/shared/ports/hmi-preview-types'
import {
  actionCode,
  actionOf,
  actionOfKind,
  HMI_ACTIONS,
  type HmiAction,
} from '@root/middleware/shared/utils/hmi/designer/designer-actions'
import {
  bindableInputs,
  bindableVariables,
  inputAccepts,
  momentaryCode,
  momentaryOf,
  writesMain,
} from '@root/middleware/shared/utils/hmi/designer/designer-binding'
import { propertyText, widgetIsA } from '@root/middleware/shared/utils/hmi/designer/designer-canvas'
import { seriesCount, type StatesSpec, stString } from '@root/middleware/shared/utils/hmi/designer/designer-edits'
import {
  type DesignerElement,
  type DesignerModel,
  type DesignerStateRow,
  type StateOperator,
  stringLiteralValue,
} from '@root/middleware/shared/utils/hmi/designer/designer-model'
import { propertyIgnored, shownSpan, SPAN } from '@root/middleware/shared/utils/hmi/designer/designer-span'
import {
  WIDGET_SIZE_MAX,
  WIDGET_SIZE_MIN,
  type WidgetDesignSize,
} from '@root/middleware/shared/utils/hmi/designer/widget-design'
import { lastOf } from '@root/middleware/shared/utils/hmi/last-of'
import { type ReactNode, useEffect, useState } from 'react'

import { DesignerSelect, Field, FIELD_CLASS } from './parts'

export interface InspectorActions {
  setProperty: (element: string, property: string, value: string | null) => void
  bind: (element: string, property: string, variable: string | null) => void
  setEvent: (element: string, event: string, code: string | null) => void
  /** Gives properties their states, in one step; null takes a property's states away. */
  setStates: (element: string, changes: ReadonlyArray<{ property: string; states: StatesSpec | null }>) => void
  rename: (element: string, newName: string) => void
  remove: (element: string) => void
  /** Removes a data series (from 1; the first stays), moving the later ones down. */
  removeSeries: (element: string, index: number) => void
}

const NONE = '__none__'
const same = (a: string, b: string): boolean => a.toUpperCase() === b.toUpperCase()

/** A text field that commits on Enter or when it loses focus. */
function CommitField(props: {
  value: string
  placeholder?: string
  onCommit: (text: string) => void
  testId?: string
}) {
  const [text, setText] = useState(props.value)
  useEffect(() => setText(props.value), [props.value])
  const commit = () => {
    if (text !== props.value) props.onCommit(text)
  }
  return (
    <input
      className={FIELD_CLASS}
      value={text}
      placeholder={props.placeholder}
      data-testid={props.testId}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit()
        if (e.key === 'Escape') setText(props.value)
      }}
    />
  )
}

function PropertyEditor(props: {
  property: HmiWidgetProperty
  element: DesignerElement
  model: DesignerModel
  catalog: HmiWidgetCatalog
  onChange: (value: string | null) => void
  /** Shown and edited in place of the value the element declares. */
  value?: string
  testId?: string
}) {
  const { property, element } = props
  const written = props.value ?? element.props.find((p) => same(p.name, property.name))?.value
  const testId = props.testId ?? `hmi-prop-${property.name}`
  switch (property.kind) {
    case 'bool': {
      const value = (written ?? property.defaultValue ?? 'FALSE').trim().toUpperCase() === 'TRUE'
      return (
        <ToggleSwitch
          checked={value}
          onCheckedChange={(on) => props.onChange(on ? 'TRUE' : 'FALSE')}
          aria-label={property.name}
        />
      )
    }
    case 'string': {
      const shown = written === undefined ? '' : (stringLiteralValue(written) ?? written)
      const placeholder = property.defaultValue
        ? (stringLiteralValue(property.defaultValue) ?? property.defaultValue)
        : ''
      return (
        <CommitField
          value={shown}
          placeholder={placeholder}
          testId={testId}
          onCommit={(text) => props.onChange(text === '' ? null : stString(text))}
        />
      )
    }
    case 'enum': {
      const members = property.enumMembers ?? []
      const current = (written === undefined ? undefined : lastOf(written.split('#'))) ?? NONE
      return (
        <DesignerSelect
          value={members.find((m) => same(m, current)) ?? NONE}
          testId={testId}
          options={[
            {
              value: NONE,
              label: `Default${property.defaultValue ? ` (${lastOf(property.defaultValue.split('#'))})` : ''}`,
            },
            ...members.map((m) => ({ value: m, label: m })),
          ]}
          onChange={(v) => props.onChange(v === NONE ? null : `${property.type}#${v}`)}
        />
      )
    }
    case 'color': {
      const named = props.catalog.colors.find((c) => written !== undefined && same(`COLOR.${c}`, written.trim()))
      const custom = written !== undefined && !named ? written.trim() : null
      const hex = custom?.match(/^16#([0-9A-F]{6})$/i)?.[1]
      return (
        <div className='flex gap-1'>
          <DesignerSelect
            value={named ?? (custom !== null ? '__custom__' : NONE)}
            testId={testId}
            options={[
              { value: NONE, label: 'Default' },
              ...props.catalog.colors.map((c) => ({ value: c, label: c })),
              { value: '__custom__', label: 'Custom' },
            ]}
            onChange={(v) => props.onChange(v === NONE ? null : v === '__custom__' ? '16#000000' : `COLOR.${v}`)}
          />
          {custom !== null && (
            <input
              type='color'
              aria-label={`${property.name} color`}
              className='h-[28px] w-10 cursor-pointer rounded-md border border-neutral-300 bg-white dark:border-neutral-850'
              value={`#${hex ?? '000000'}`}
              onChange={(e) => props.onChange(`16#${e.target.value.slice(1).toUpperCase()}`)}
            />
          )}
        </div>
      )
    }
    case 'elementRef': {
      const target = written === undefined ? null : stringLiteralValue(written)
      const others = props.model.elements.filter((e) => !same(e.name, element.name))
      return (
        <DesignerSelect
          value={others.find((e) => target !== null && same(e.name, target))?.name ?? NONE}
          testId={testId}
          options={[{ value: NONE, label: 'None' }, ...others.map((e) => ({ value: e.name, label: e.name }))]}
          onChange={(v) => props.onChange(v === NONE ? null : stString(v))}
        />
      )
    }
    default:
      return (
        <CommitField
          value={written ?? ''}
          placeholder={property.defaultValue ?? ''}
          testId={testId}
          onCommit={(text) => props.onChange(text.trim() === '' ? null : text.trim())}
        />
      )
  }
}

const OPERATOR_LABELS: ReadonlyArray<[StateOperator, string]> = [
  ['=', 'is'],
  ['<>', 'is not'],
  ['>', 'above'],
  ['>=', 'at least'],
  ['<', 'below'],
  ['<=', 'at most'],
]
const LINK_CLASS = 'font-caption text-xs font-medium text-brand-medium hover:text-brand-medium-dark'
const CAPTION_CLASS = 'font-caption text-xs text-neutral-700 dark:text-neutral-300'

const isBool = (variable: HmiPlcVariable | undefined): boolean => variable?.type.trim().toUpperCase() === 'BOOL'
/** What a variable is first compared with: TRUE, an empty text or 0, by its type. */
const firstOperand = (variable: HmiPlcVariable | undefined): string =>
  isBool(variable) ? 'TRUE' : /^W?STRING/i.test(variable?.type.trim() ?? '') ? "''" : '0'

/** The value a property has while no state holds, when it is first given states. */
function valueWithoutStates(property: HmiWidgetProperty, element: DesignerElement): string {
  const written = element.props.find((p) => same(p.name, property.name))?.value
  if (written !== undefined) return written
  if (property.defaultValue) return property.defaultValue
  return property.kind === 'bool' ? 'FALSE' : property.kind === 'string' ? "''" : '0'
}

/** One condition: the property it changes, the variable and comparison it waits for, and the value it gives. */
function ConditionCard(props: {
  /** Place in the list, from 1. */
  number: number
  property: HmiWidgetProperty
  /** The properties a condition can change. */
  properties: readonly HmiWidgetProperty[]
  element: DesignerElement
  model: DesignerModel
  catalog: HmiWidgetCatalog
  variables: readonly HmiPlcVariable[]
  row: DesignerStateRow
  onChange: (change: Partial<DesignerStateRow>) => void
  onProperty: (property: string) => void
  onRemove: () => void
}) {
  const { property, row } = props
  const id = `hmi-state-${props.number}`
  const variableOf = (path: string) => props.variables.find((v) => same(v.path, path))
  const variable = variableOf(row.variable)
  return (
    <div
      className='flex flex-col gap-1 rounded-md border border-neutral-200 p-2 dark:border-neutral-850'
      data-testid={id}
    >
      <div className='flex items-center gap-1'>
        <div className='min-w-0 flex-1'>
          <DesignerSelect
            value={property.name}
            testId={`${id}-property`}
            options={props.properties.map((p) => ({ value: p.name, label: p.name }))}
            onChange={props.onProperty}
          />
        </div>
        <button
          type='button'
          aria-label={`Remove condition ${props.number}`}
          data-testid={`${id}-remove`}
          onClick={props.onRemove}
          className='flex h-6 w-6 shrink-0 items-center justify-center rounded text-neutral-700 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-850'
        >
          ×
        </button>
      </div>
      <div className='flex items-center gap-1'>
        <span className={cn(CAPTION_CLASS, 'w-9 shrink-0')}>When</span>
        <div className='min-w-0 flex-1'>
          <DesignerSelect
            value={row.variable}
            testId={`${id}-variable`}
            options={[
              ...(variable ? [] : [{ value: row.variable, label: row.variable }]),
              ...props.variables.map((v) => ({ value: v.path, label: `${v.path} : ${v.type}` })),
            ]}
            onChange={(path) => {
              const next = variableOf(path)
              const sameKind = firstOperand(next) === firstOperand(variable)
              props.onChange({
                variable: path,
                ...(sameKind ? {} : { operand: firstOperand(next) }),
                ...(isBool(next) ? { operator: '=' } : {}),
              })
            }}
          />
        </div>
      </div>
      <div className='flex items-center gap-1'>
        <span className='w-9 shrink-0' />
        {isBool(variable) ? (
          <div className='min-w-0 flex-1'>
            <DesignerSelect
              value={row.operand.trim().toUpperCase() === 'FALSE' ? 'FALSE' : 'TRUE'}
              testId={`${id}-operand`}
              options={[
                { value: 'TRUE', label: 'is TRUE' },
                { value: 'FALSE', label: 'is FALSE' },
              ]}
              onChange={(operand) => props.onChange({ operator: '=', operand })}
            />
          </div>
        ) : (
          <>
            <div className='w-[84px] shrink-0'>
              <DesignerSelect
                value={row.operator}
                testId={`${id}-operator`}
                options={OPERATOR_LABELS.map(([operator, label]) => ({ value: operator, label }))}
                onChange={(chosen) => {
                  const operator = OPERATOR_LABELS.find(([o]) => o === chosen)?.[0]
                  if (operator) props.onChange({ operator })
                }}
              />
            </div>
            <CommitField
              value={row.operand}
              testId={`${id}-operand`}
              onCommit={(operand) => operand.trim() !== '' && props.onChange({ operand: operand.trim() })}
            />
          </>
        )}
      </div>
      <div className='flex items-center gap-1'>
        <span className={cn(CAPTION_CLASS, 'w-9 shrink-0')}>Set to</span>
        <div className='min-w-0 flex-1'>
          <PropertyEditor
            property={property}
            element={props.element}
            model={props.model}
            catalog={props.catalog}
            value={row.value}
            testId={`${id}-value`}
            onChange={(next) => props.onChange({ value: next ?? property.defaultValue ?? row.value })}
          />
        </div>
      </div>
    </div>
  )
}

/** Inputs set by the designer itself rather than in the inspector. */
const MANAGED = new Set(['PARENT'])

export type PropertyTab = 'data' | 'style' | 'layout' | 'actions'

const TABS: ReadonlyArray<[PropertyTab, string]> = [
  ['data', 'Data'],
  ['style', 'Style'],
  ['layout', 'Layout'],
  ['actions', 'Behavior'],
]

const Empty = ({ children }: { children: string }) => (
  <p className='font-caption text-xs text-neutral-700 dark:text-neutral-400'>{children}</p>
)

/** The widget block's own drawing size, shown while none of its parts is selected. */
export function WidgetCard(props: {
  name: string
  /** The size the block states; null when it states none. */
  size: WidgetDesignSize | null
  /** The size the designer shows. */
  shown: WidgetDesignSize
  locked: boolean
  onSize: (size: WidgetDesignSize) => void
  /** The widget's variables table, below its size. */
  children?: ReactNode
}) {
  const side = (label: string, key: 'width' | 'height') => (
    <Field label={label} hint={`${WIDGET_SIZE_MIN} to ${WIDGET_SIZE_MAX}`}>
      <CommitField
        value={props.size ? String(props.size[key]) : ''}
        placeholder={String(props.shown[key])}
        testId={`hmi-widget-${key}`}
        onCommit={(text) => {
          const value = Number.parseInt(text, 10)
          if (Number.isFinite(value)) props.onSize({ ...props.shown, ...props.size, [key]: value })
        }}
      />
    </Field>
  )
  return (
    <div
      className='absolute right-3 top-3 z-10 flex max-h-[calc(100%-24px)] w-64 flex-col overflow-hidden rounded-lg border border-neutral-200 bg-white shadow-[0_8px_24px_rgba(1,30,75,0.14)] dark:border-neutral-850 dark:bg-neutral-950'
      data-testid='hmi-widget-card'
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className='flex shrink-0 items-center gap-2 bg-neutral-50 px-3 py-2 dark:bg-neutral-900'>
        <span className='min-w-0 flex-1 truncate font-caption text-xs font-medium text-neutral-1000 dark:text-white'>
          {props.name}
        </span>
        <span className='shrink-0 font-caption text-[11px] text-neutral-850 dark:text-neutral-400'>Widget</span>
      </div>
      <div className='flex min-h-0 flex-col overflow-y-auto'>
        <fieldset disabled={props.locked} className='grid grid-cols-2 gap-2 p-3'>
          {side('Width', 'width')}
          {side('Height', 'height')}
        </fieldset>
        {props.children && (
          <div
            className='border-t border-neutral-200 p-2 dark:border-neutral-850'
            data-testid='hmi-widget-card-variables'
          >
            <p className='px-1 pb-2 font-caption text-xs font-medium text-neutral-1000 dark:text-white'>Variables</p>
            {props.children}
          </div>
        )}
      </div>
    </div>
  )
}

/** The selected element's properties, pinned to the canvas's top-right corner; collapses to its header. */
export function PropertiesCard(props: {
  model: DesignerModel
  element: DesignerElement
  catalog: HmiWidgetCatalog
  variables: readonly HmiPlcVariable[]
  screens: readonly string[]
  actions: InspectorActions
  locked: boolean
  onShowInCode: (element: string) => void
  /** Groups the selection into a new widget of this name; absent where grouping is not offered. */
  onGroup?: (widget: string) => boolean
}) {
  const { element, catalog, actions } = props
  const [groupName, setGroupName] = useState<string | null>(null)
  const [tab, setTab] = useState<PropertyTab>('data')
  const [collapsed, setCollapsed] = useState(false)
  const info: HmiWidgetInfo | undefined = catalog.widgets.get(element.type.toUpperCase())
  const binding = (property: string) =>
    props.model.bindings.find((b) => same(b.element, element.name) && same(b.property, property))?.variable
  const series = info?.series
  const inSeries = (name: string) =>
    series !== undefined && [series.count, ...series.values, ...series.colors].some((n) => same(n, name))
  const editable = (group: HmiWidgetProperty['group']) =>
    (info?.properties ?? []).filter(
      (p) =>
        p.group === group &&
        !MANAGED.has(p.name.toUpperCase()) &&
        !(info?.main && same(info.main.name, p.name)) &&
        !inSeries(p.name),
    )
  const conditionVariables = props.variables.filter((v) => !v.struct && !v.source)
  const statesOf = (property: string) =>
    props.model.states.find((s) => same(s.element, element.name) && same(s.property, property))
  const mainProperty = info?.main ? info.properties.find((p) => same(p.name, info.main?.name ?? '')) : undefined
  const row = (p: HmiWidgetProperty) => {
    const ignored = propertyIgnored(props.model, catalog, element, p.name)
    const enabled = ignored === null
    const declared = propertyText(element, catalog, p.name)
    const shown = same(p.name, SPAN) ? shownSpan(props.model, catalog, element) : null
    const scaled = shown !== null && declared !== undefined && String(shown) !== declared.trim()
    const states = statesOf(p.name)
    return (
      <Field
        key={p.name}
        label={p.name}
        hint={`${p.type}${p.defaultValue ? ` = ${p.defaultValue}` : ''}${scaled ? `, shown at ${shown}%` : ''}${states ? '; the Behavior tab changes it on conditions' : ''}`}
      >
        <fieldset
          disabled={!enabled}
          data-testid={`hmi-prop-row-${p.name}`}
          title={ignored ?? undefined}
          className={cn('min-w-0', !enabled && 'opacity-50')}
        >
          <PropertyEditor
            property={p}
            element={element}
            model={props.model}
            catalog={catalog}
            {...(states ? { value: states.otherwise } : {})}
            onChange={(value) =>
              states
                ? actions.setStates(element.name, [
                    {
                      property: p.name,
                      states: { rows: states.rows, otherwise: value ?? p.defaultValue ?? states.otherwise },
                    },
                  ])
                : actions.setProperty(element.name, p.name, value)
            }
          />
        </fieldset>
      </Field>
    )
  }
  /** A property's states with one more condition, which starts from another value than the property has. */
  const withState = (p: HmiWidgetProperty, row?: DesignerStateRow): StatesSpec | null => {
    const first = conditionVariables[0]
    if (!first) return null
    const states = statesOf(p.name)
    const otherwise = states?.otherwise ?? valueWithoutStates(p, element)
    const value = p.kind === 'bool' ? (otherwise.trim().toUpperCase() === 'TRUE' ? 'FALSE' : 'TRUE') : otherwise
    const added = row
      ? { ...row, value }
      : { variable: first.path, operator: '=' as const, operand: firstOperand(first), value }
    return { rows: [...(states?.rows ?? []), added], otherwise }
  }
  const eventCode = (event: string) =>
    props.model.events.find((e) => same(e.element, element.name) && same(e.event, event))?.code ?? ''
  const momentary = info?.momentary
  const pressBinding = momentary ? momentaryOf(eventCode(momentary.changed), element.name, momentary) : null
  const mainBound = momentary ? pressBinding?.variable : info?.main ? binding(info.main.name) : undefined
  const bindMain = (variable: string | null, whilePressed = pressBinding?.whilePressed ?? true) => {
    if (!info?.main) return
    if (!momentary) return actions.bind(element.name, info.main.name, variable)
    actions.setEvent(
      element.name,
      momentary.changed,
      variable === null ? null : momentaryCode(element.name, momentary, { variable, whilePressed }),
    )
  }
  const content = (() => {
    switch (tab) {
      case 'data': {
        const rows = editable('data')
        const inputs = info
          ? bindableInputs(info, (block) => !same(block, 'HmiComposite') && widgetIsA(catalog, block, 'HmiComposite'))
          : []
        const inputRows = inputs.map((p) => (
          <Field key={p.name} label={p.inOut ? `${p.name} (the widget can change it)` : p.name} hint={p.type}>
            <DesignerSelect
              value={binding(p.name) ?? NONE}
              testId={`hmi-input-binding-${p.name}`}
              options={[
                { value: NONE, label: 'Not bound' },
                ...props.variables
                  .filter((v) => inputAccepts(p, v))
                  .map((v) => ({ value: v.path, label: `${v.path} : ${v.type}` })),
              ]}
              onChange={(v) => actions.bind(element.name, p.name, v === NONE ? null : v)}
            />
          </Field>
        ))
        if (!info?.main && rows.length === 0 && inputs.length === 0) return <Empty>This widget shows no data.</Empty>
        if (info?.main && series) {
          const countProperty = info.properties.find((p) => same(p.name, series.count))
          const count = seriesCount(element, series, Number.parseInt(countProperty?.defaultValue ?? '1', 10))
          const choices = [
            { value: NONE, label: 'Not bound' },
            ...bindableVariables(info.main, props.variables, writesMain(info)).map((v) => ({
              value: v.path,
              label: `${v.path} : ${v.type}`,
            })),
          ]
          return (
            <>
              {series.values.slice(0, count).map((value, i) => {
                const colour = info.properties.find((p) => same(p.name, series.colors[i]))
                return (
                  <div key={value} className='flex flex-col gap-1' data-testid={`hmi-series-${i + 1}`}>
                    <Field label={`Series ${i + 1}`}>
                      <DesignerSelect
                        value={(i === 0 ? mainBound : binding(value)) ?? NONE}
                        testId={i === 0 ? 'hmi-main-binding' : `hmi-series-${i + 1}-binding`}
                        options={choices}
                        onChange={(v) =>
                          i === 0
                            ? bindMain(v === NONE ? null : v)
                            : actions.bind(element.name, value, v === NONE ? null : v)
                        }
                      />
                    </Field>
                    <div className='flex items-end gap-2'>
                      <div className='min-w-0 flex-1' data-testid={`hmi-series-${i + 1}-color`}>
                        {colour && row(colour)}
                      </div>
                      {i > 0 && (
                        <button
                          type='button'
                          aria-label={`Remove series ${i + 1}`}
                          title={`Remove series ${i + 1}`}
                          data-testid={`hmi-series-${i + 1}-remove`}
                          disabled={props.locked}
                          onClick={() => actions.removeSeries(element.name, i)}
                          className='mb-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-neutral-300 text-neutral-850 hover:bg-neutral-100 disabled:opacity-50 dark:border-neutral-850 dark:text-neutral-300 dark:hover:bg-neutral-900'
                        >
                          ×
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
              <button
                type='button'
                data-testid='hmi-series-add'
                disabled={props.locked || count >= series.values.length}
                title={count >= series.values.length ? `At most ${series.values.length} series` : 'Add a series'}
                onClick={() => actions.setProperty(element.name, series.count, String(count + 1))}
                className='h-7 rounded-md border border-dashed border-neutral-300 font-caption text-xs text-neutral-850 hover:bg-neutral-100 disabled:opacity-50 dark:border-neutral-850 dark:text-neutral-300 dark:hover:bg-neutral-900'
              >
                + Add series
              </button>
              {rows.map(row)}
              {inputRows}
            </>
          )
        }
        return (
          <>
            {info?.main && (
              <Field
                label={
                  momentary
                    ? 'Variable'
                    : info.twoWay
                      ? `${info.main.name} (the operator can change it)`
                      : info.main.name
                }
              >
                <DesignerSelect
                  value={mainBound ?? NONE}
                  testId='hmi-main-binding'
                  options={[
                    { value: NONE, label: 'Not bound' },
                    ...bindableVariables(info.main, props.variables, writesMain(info)).map((v) => ({
                      value: v.path,
                      label: `${v.path} : ${v.type}`,
                    })),
                  ]}
                  onChange={(v) => bindMain(v === NONE ? null : v)}
                />
              </Field>
            )}
            {momentary && pressBinding && (
              <Field label='Behavior'>
                <DesignerSelect
                  value={pressBinding.whilePressed ? 'true' : 'false'}
                  testId='hmi-main-press'
                  options={[
                    { value: 'true', label: 'Set to TRUE while pressed' },
                    { value: 'false', label: 'Set to FALSE while pressed' },
                  ]}
                  onChange={(v) => bindMain(pressBinding.variable, v === 'true')}
                />
              </Field>
            )}
            {mainBound === undefined && mainProperty && row(mainProperty)}
            {rows.map(row)}
            {inputRows}
          </>
        )
      }
      case 'style': {
        const rows = editable('display')
        return rows.length > 0 ? rows.map(row) : <Empty>This widget has no style properties.</Empty>
      }
      case 'layout': {
        // A pipe's Path is its shape, dragged on the canvas: the panel only offers to drop it.
        const shaped = widgetIsA(catalog, element.type, 'HmiPipe')
        const rows = editable('layout').filter((p) => !(shaped && same(p.name, 'Path')))
        if (rows.length === 0) return <Empty>This widget has no layout properties.</Empty>
        return (
          <>
            {rows.map(row)}
            {shaped && element.props.some((p) => same(p.name, 'Path')) && (
              <button
                type='button'
                onClick={() => actions.setProperty(element.name, 'Path', null)}
                className='self-start font-caption text-xs font-medium text-brand-medium hover:text-brand-medium-dark'
                data-testid='hmi-pipe-reset-shape'
              >
                Reset shape
              </button>
            )}
          </>
        )
      }
      case 'actions': {
        const events = info?.events ?? []
        const changeable = (info?.properties ?? []).filter(
          (p) =>
            !MANAGED.has(p.name.toUpperCase()) &&
            p.kind !== 'elementRef' &&
            !inSeries(p.name) &&
            binding(p.name) === undefined,
        )
        const conditions = changeable.flatMap((p) => (statesOf(p.name)?.rows ?? []).map((row, at) => ({ p, row, at })))
        const without = (p: HmiWidgetProperty, at: number): StatesSpec | null => {
          const states = statesOf(p.name)
          const rows = states?.rows.filter((_, i) => i !== at) ?? []
          return states && rows.length > 0 ? { rows, otherwise: states.otherwise } : null
        }
        const add = () => {
          const p = changeable.find((c) => same(c.name, 'Visible')) ?? changeable[0]
          const states = p ? withState(p) : null
          if (p && states) actions.setStates(element.name, [{ property: p.name, states }])
        }
        return (
          <>
            {conditions.map(({ p, row, at }, n) => (
              <ConditionCard
                key={`${p.name}-${at}`}
                number={n + 1}
                property={p}
                properties={changeable}
                element={element}
                model={props.model}
                catalog={catalog}
                variables={conditionVariables}
                row={row}
                onChange={(change) => {
                  const states = statesOf(p.name)
                  if (states)
                    actions.setStates(element.name, [
                      {
                        property: p.name,
                        states: {
                          rows: states.rows.map((r, i) => (i === at ? { ...r, ...change } : r)),
                          otherwise: states.otherwise,
                        },
                      },
                    ])
                }}
                onProperty={(name) => {
                  const target = changeable.find((c) => c.name === name)
                  const moved = target && !same(name, p.name) ? withState(target, row) : null
                  if (target && moved)
                    actions.setStates(element.name, [
                      { property: p.name, states: without(p, at) },
                      { property: target.name, states: moved },
                    ])
                }}
                onRemove={() => actions.setStates(element.name, [{ property: p.name, states: without(p, at) }])}
              />
            ))}
            {changeable.length > 0 && (
              <button
                type='button'
                disabled={conditionVariables.length === 0}
                title={
                  conditionVariables.length === 0
                    ? 'A condition needs a variable: there is none yet'
                    : 'Change a property while a variable meets a condition'
                }
                data-testid='hmi-state-new'
                onClick={add}
                className={cn(LINK_CLASS, 'self-start disabled:opacity-50')}
              >
                + Condition
              </button>
            )}
            {events.map((event) => (
              <ActionEditor
                key={event}
                event={event}
                code={eventCode(event)}
                screens={props.screens}
                variables={props.variables.filter((v) => !v.struct)}
                onChange={(code) => actions.setEvent(element.name, event, code)}
              />
            ))}
          </>
        )
      }
      default: {
        const unhandled: never = tab
        return unhandled
      }
    }
  })()
  return (
    <div
      className='absolute right-3 top-3 z-10 flex max-h-[calc(100%-24px)] w-64 flex-col overflow-hidden rounded-lg border border-neutral-200 bg-white shadow-[0_8px_24px_rgba(1,30,75,0.14)] dark:border-neutral-850 dark:bg-neutral-950'
      data-testid='hmi-inspector'
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className='flex shrink-0 items-center gap-2 bg-neutral-50 px-3 py-2 dark:bg-neutral-900'>
        <NameField
          value={element.name}
          disabled={props.locked || element.locked !== null}
          onCommit={(name) => actions.rename(element.name, name.trim())}
        />
        <span className='shrink-0 font-caption text-[11px] text-neutral-850 dark:text-neutral-400'>
          {(info?.name ?? element.type).replace(/^Hmi/i, '')}
        </span>
        <button
          type='button'
          aria-label={collapsed ? 'Expand the properties' : 'Collapse the properties'}
          data-testid='hmi-properties-collapse'
          onClick={() => setCollapsed(!collapsed)}
          className='flex h-6 w-6 shrink-0 items-center justify-center rounded hover:bg-neutral-100 dark:hover:bg-neutral-850'
        >
          <svg
            width='13'
            height='13'
            viewBox='0 0 24 24'
            fill='none'
            strokeWidth='2.4'
            strokeLinecap='round'
            strokeLinejoin='round'
            className='stroke-neutral-850 dark:stroke-neutral-400'
            aria-hidden='true'
          >
            <path d={collapsed ? 'm6 9 6 6 6-6' : 'm18 15-6-6-6 6'} />
          </svg>
        </button>
      </div>
      {!collapsed && (
        <>
          {element.locked ? (
            <p
              className='p-3 font-caption text-xs text-neutral-850 dark:text-neutral-400'
              data-testid='hmi-inspector-locked'
            >
              {element.name} is edited in the code view: {element.locked}.
            </p>
          ) : (
            <>
              <div className='shrink-0 px-3 pt-2'>
                <div
                  role='tablist'
                  aria-label='Property groups'
                  className='flex gap-0.5 rounded-lg bg-neutral-100 p-[3px] dark:bg-neutral-900'
                >
                  {TABS.map(([t, label]) => (
                    <button
                      key={t}
                      role='tab'
                      type='button'
                      aria-selected={tab === t}
                      data-testid={`hmi-prop-tab-${t}`}
                      onClick={() => setTab(t)}
                      className={cn(
                        'h-6 flex-1 rounded-md font-caption text-[11px] text-neutral-850 dark:text-neutral-400',
                        tab === t && 'bg-white font-semibold text-brand-medium shadow-sm dark:bg-neutral-800',
                      )}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <div className='min-h-0 flex-1 overflow-y-auto' data-testid='hmi-properties-body'>
                <fieldset disabled={props.locked} className='flex min-w-0 flex-col gap-2.5 p-3'>
                  {content}
                </fieldset>
              </div>
            </>
          )}
          <div className='flex shrink-0 items-center gap-2 border-t border-neutral-100 px-3 py-1.5 dark:border-neutral-850'>
            <button
              type='button'
              onClick={() => props.onShowInCode(element.name)}
              className='font-caption text-xs font-medium text-brand-medium hover:text-brand-medium-dark'
              data-testid='hmi-show-in-code'
            >
              Show in code
            </button>
            {props.onGroup && groupName === null && (
              <button
                type='button'
                disabled={props.locked}
                onClick={() => setGroupName('')}
                className='font-caption text-xs font-medium text-brand-medium hover:text-brand-medium-dark disabled:opacity-40'
                data-testid='hmi-group'
              >
                Group into widget
              </button>
            )}
            {props.onGroup && groupName !== null && (
              <form
                className='flex min-w-0 items-center gap-1'
                onSubmit={(e) => {
                  e.preventDefault()
                  if (groupName.trim() !== '' && props.onGroup?.(groupName.trim())) setGroupName(null)
                }}
              >
                <input
                  autoFocus
                  aria-label='Widget name'
                  placeholder='Widget name'
                  value={groupName}
                  data-testid='hmi-group-name'
                  onChange={(e) => setGroupName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setGroupName(null)
                    e.stopPropagation()
                  }}
                  className='h-6 w-28 rounded border border-neutral-200 bg-white px-1.5 font-caption text-xs text-neutral-1000 outline-none focus:border-brand dark:border-neutral-850 dark:bg-neutral-950 dark:text-neutral-300'
                />
                <button
                  type='submit'
                  data-testid='hmi-group-create'
                  className='font-caption text-xs font-medium text-brand-medium hover:text-brand-medium-dark'
                >
                  Create
                </button>
              </form>
            )}
            <div className='flex-1' />
            <button
              type='button'
              aria-label={`Delete ${element.name}`}
              title={`Delete ${element.name}`}
              data-testid='hmi-delete-element'
              disabled={props.locked}
              onClick={() => actions.remove(element.name)}
              className='flex h-6 w-6 items-center justify-center rounded hover:bg-neutral-100 disabled:opacity-40 dark:hover:bg-neutral-850'
            >
              <svg
                width='15'
                height='15'
                viewBox='0 0 24 24'
                fill='none'
                strokeWidth='2'
                strokeLinecap='round'
                strokeLinejoin='round'
                className='stroke-neutral-700'
                aria-hidden='true'
              >
                <path d='M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3' />
              </svg>
            </button>
          </div>
        </>
      )}
    </div>
  )
}

/** The element's name in the card's header, edited in place; commits on Enter or when it loses focus. */
function NameField(props: { value: string; disabled: boolean; onCommit: (name: string) => void }) {
  const [text, setText] = useState(props.value)
  useEffect(() => setText(props.value), [props.value])
  const commit = () => {
    if (text.trim() !== '' && text !== props.value) props.onCommit(text)
    else setText(props.value)
  }
  return (
    <input
      aria-label='Name'
      data-testid='hmi-element-name'
      value={text}
      disabled={props.disabled}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          commit()
        }
        if (e.key === 'Escape') setText(props.value)
      }}
      className='min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 font-display text-sm font-semibold text-neutral-1000 outline-none hover:border-neutral-300 focus:border-brand-medium-dark focus:bg-white dark:text-white dark:focus:bg-neutral-950'
    />
  )
}

/** One event's action: what kind it is, then what it needs (a screen, a variable and value, or ST code). */
function ActionEditor(props: {
  event: string
  code: string
  screens: readonly string[]
  variables: readonly HmiPlcVariable[]
  onChange: (code: string | null) => void
}) {
  const [action, setAction] = useState<HmiAction>(() => actionOf(props.code))
  useEffect(() => {
    const read = actionOf(props.code)
    setAction((draft) => (actionCode(draft) === actionCode(read) ? draft : read))
  }, [props.code])
  const change = (next: HmiAction) => {
    setAction(next)
    const code = actionCode(next)
    if (code !== null) props.onChange(code)
    else if (next.kind === 'none') props.onChange(null)
  }
  const variableOptions = (kind: 'set' | 'toggle') => [
    { value: NONE, label: 'Pick a variable' },
    ...props.variables
      .filter((v) => kind === 'set' || v.type.toUpperCase() === 'BOOL')
      .map((v) => ({ value: v.path, label: `${v.path} : ${v.type}` })),
  ]
  return (
    <div className='flex flex-col gap-1.5' data-testid={`hmi-event-${props.event}`}>
      <Field label={`When ${props.event}`}>
        <DesignerSelect
          value={action.kind}
          testId={`hmi-action-${props.event}`}
          options={HMI_ACTIONS.map((a) => ({ value: a.kind, label: a.label }))}
          onChange={(kind) => {
            const known = HMI_ACTIONS.find((a) => a.kind === kind)
            if (known) change(actionOfKind(known.kind, action))
          }}
        />
      </Field>
      {action.kind === 'show' && (
        <Field label='Screen'>
          <DesignerSelect
            value={props.screens.find((s) => same(s, action.screen)) ?? NONE}
            testId={`hmi-action-screen-${props.event}`}
            options={[{ value: NONE, label: 'Pick a screen' }, ...props.screens.map((s) => ({ value: s, label: s }))]}
            onChange={(screen) => screen !== NONE && change({ kind: 'show', screen })}
          />
        </Field>
      )}
      {(action.kind === 'set' || action.kind === 'toggle') && (
        <Field label='Variable'>
          <DesignerSelect
            value={props.variables.find((v) => same(v.path, action.variable))?.path ?? NONE}
            testId={`hmi-action-variable-${props.event}`}
            options={variableOptions(action.kind)}
            onChange={(variable) => variable !== NONE && change({ ...action, variable })}
          />
        </Field>
      )}
      {action.kind === 'set' && (
        <Field label='Value'>
          <CommitField
            value={action.value}
            placeholder='TRUE, 42, 1.5…'
            testId={`hmi-action-value-${props.event}`}
            onCommit={(value) => change({ ...action, value })}
          />
        </Field>
      )}
      {action.kind === 'code' && <EventCode code={action.code} onCommit={(code) => change({ kind: 'code', code })} />}
    </div>
  )
}

function EventCode(props: { code: string; onCommit: (code: string) => void }) {
  const [text, setText] = useState(props.code)
  useEffect(() => setText(props.code), [props.code])
  return (
    <textarea
      data-testid='hmi-event-code'
      className={`${FIELD_CLASS} h-20 resize-y py-1 font-mono`}
      value={text}
      placeholder='ST statements'
      onChange={(e) => setText(e.target.value)}
      onBlur={() => text !== props.code && props.onCommit(text)}
    />
  )
}
