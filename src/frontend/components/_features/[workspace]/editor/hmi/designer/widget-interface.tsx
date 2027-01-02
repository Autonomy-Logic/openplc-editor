/**
 * The inputs and outputs of a widget made of parts, in the designer's side panel: each can be dragged onto a part to
 * bind it, removed, and new ones are declared from the form below the list.
 */
import { useOpenPLCStore } from '@root/frontend/store'
import type { HmiPlcVariable } from '@root/middleware/shared/ports/hmi-preview-types'
import type { WidgetVariable, WidgetVariableDirection } from '@root/middleware/shared/utils/hmi/designer/widget-design'
import { useId, useState } from 'react'

import { VARIABLE_MIME } from './palette'
import { DesignerSelect } from './parts'

const ELEMENTARY_TYPES = ['BOOL', 'INT', 'DINT', 'UINT', 'UDINT', 'REAL', 'LREAL', 'STRING', 'TIME'] as const
const FIELD =
  'h-7 w-full rounded-md border border-neutral-200 bg-white px-2 font-caption text-xs text-neutral-1000 outline-none focus:border-brand dark:border-neutral-850 dark:bg-neutral-950 dark:text-neutral-300'
const DIRECTIONS = [
  { value: 'input', label: 'Input' },
  { value: 'inout', label: 'In-out' },
  { value: 'output', label: 'Output' },
] as const
const below = (path: string, field: string): boolean =>
  field.length > path.length &&
  field.toUpperCase().startsWith(path.toUpperCase()) &&
  (field[path.length] === '.' || field[path.length] === '[')

export function WidgetInterfacePanel(props: {
  variables: readonly WidgetVariable[]
  /** What the designer lists below the variables: the fields of those of a structure type. */
  fields: readonly HmiPlcVariable[]
  filter: string
  disabled: boolean
  /** Declares a variable from the form below the list; no form when absent. */
  onAdd?: (direction: WidgetVariableDirection, name: string, type: string) => boolean
  onRemove: (name: string) => void
}) {
  const projectTypes = useOpenPLCStore((s) => s.project.data.dataTypes)
  const [name, setName] = useState('')
  const [type, setType] = useState('BOOL')
  const [direction, setDirection] = useState<WidgetVariableDirection>('input')
  const types = useId()
  const wanted = props.filter.toUpperCase()
  const shown = props.variables.filter((v) => v.path.toUpperCase().includes(wanted))
  const add = () => {
    if (name.trim() === '' || type.trim() === '') return
    if (props.onAdd?.(direction, name.trim(), type.trim())) setName('')
  }
  const group = (which: WidgetVariableDirection, title: string) => {
    const rows = shown.filter((v) => v.direction === which)
    if (rows.length === 0) return null
    return (
      <div className='flex flex-col'>
        <p className='px-1 pb-1 font-caption text-[10px] font-semibold uppercase tracking-wider text-neutral-850 dark:text-neutral-400'>
          {title}
        </p>
        {rows.map((v) => (
          <div key={v.path} className='flex flex-col'>
            <div
              draggable={!props.disabled}
              title={`Drop on a part to bind it to ${v.path}`}
              data-testid={`hmi-widget-variable-${v.path}`}
              onDragStart={(e) => {
                e.dataTransfer.setData(VARIABLE_MIME, v.path)
                e.dataTransfer.effectAllowed = 'copy'
              }}
              className='group flex cursor-grab items-center gap-2 rounded-md px-1.5 py-1.5 font-caption text-xs text-neutral-1000 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-900'
            >
              <span className='min-w-0 flex-1 truncate'>{v.path}</span>
              <span className='shrink-0 rounded bg-neutral-100 px-1 text-[10px] font-semibold text-neutral-850 dark:bg-neutral-900 dark:text-neutral-400'>
                {v.type}
              </span>
              <button
                type='button'
                aria-label={`Remove ${v.path}`}
                data-testid={`hmi-widget-variable-remove-${v.path}`}
                disabled={props.disabled}
                onClick={() => props.onRemove(v.path)}
                className='shrink-0 px-1 text-neutral-600 opacity-0 hover:text-red-500 focus:opacity-100 group-hover:opacity-100'
              >
                ×
              </button>
            </div>
            {props.fields
              .filter((f) => !f.struct && below(v.path, f.path))
              .map((f) => (
                <div
                  key={f.path}
                  draggable={!props.disabled}
                  title={`Drop on a part to bind it to ${f.path}`}
                  data-testid={`hmi-widget-variable-${f.path}`}
                  onDragStart={(e) => {
                    e.dataTransfer.setData(VARIABLE_MIME, f.path)
                    e.dataTransfer.effectAllowed = 'copy'
                  }}
                  className='flex cursor-grab items-center gap-2 rounded-md py-1 pl-5 pr-1.5 font-caption text-xs text-neutral-850 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-900'
                >
                  <span className='min-w-0 flex-1 truncate'>{f.path.slice(v.path.length + 1)}</span>
                  <span className='shrink-0 text-[10px] font-semibold'>{f.type}</span>
                </div>
              ))}
          </div>
        ))}
      </div>
    )
  }
  return (
    <div className='flex flex-col gap-3' data-testid='hmi-widget-interface'>
      {group('input', 'Inputs')}
      {group('inout', 'In-outs')}
      {group('output', 'Outputs')}
      {props.variables.length === 0 && (
        <p className='px-1 font-caption text-xs text-neutral-700'>This widget has no input or output yet.</p>
      )}
      {props.onAdd && (
        <form
          className='flex flex-col gap-1.5 border-t border-neutral-100 pt-3 dark:border-neutral-850'
          onSubmit={(e) => {
            e.preventDefault()
            add()
          }}
        >
          <input
            aria-label='Name'
            placeholder='Name'
            value={name}
            disabled={props.disabled}
            data-testid='hmi-widget-variable-name'
            onChange={(e) => setName(e.target.value)}
            className={FIELD}
          />
          <input
            aria-label='Type'
            placeholder='Type'
            value={type}
            list={types}
            disabled={props.disabled}
            data-testid='hmi-widget-variable-type'
            onChange={(e) => setType(e.target.value)}
            className={FIELD}
          />
          <datalist id={types}>
            {[...ELEMENTARY_TYPES, ...projectTypes.map((t) => t.name)].map((t) => (
              <option key={t} value={t} />
            ))}
          </datalist>
          <div className='flex gap-1.5'>
            <div className='min-w-0 flex-1'>
              <DesignerSelect
                value={direction}
                testId='hmi-widget-variable-direction'
                options={DIRECTIONS}
                onChange={(d) => setDirection(d === 'output' ? 'output' : d === 'inout' ? 'inout' : 'input')}
              />
            </div>
            <button
              type='submit'
              disabled={props.disabled || name.trim() === ''}
              data-testid='hmi-widget-variable-add'
              className='h-7 shrink-0 rounded-md bg-brand px-3 font-caption text-xs font-medium text-white disabled:opacity-40'
            >
              Add
            </button>
          </div>
        </form>
      )}
    </div>
  )
}
