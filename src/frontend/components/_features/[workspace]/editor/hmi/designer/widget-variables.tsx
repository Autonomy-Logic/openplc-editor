/**
 * A widget block's variables on its card: the cells of the POU variables table (name, class, type picker, initial
 * value), one variable per card, editing the block's text.
 */
import { TrashIcon } from '@radix-ui/react-icons'
import type { PLCVariable } from '@root/middleware/shared/ports/types'
import { createColumnHelper, flexRender, getCoreRowModel, useReactTable } from '@tanstack/react-table'
import { type MouseEvent, useMemo, useRef, useState } from 'react'

import { useOpenPLCStore } from '../../../../../../store'
import { buildTypeContext } from '../../../../../../utils/generate-iec-string-to-variables'
import { EditableInitialValueCell, EditableNameCell } from '../../../../../_molecules/variables-table/editable-cell'
import { SelectableClassCell, SelectableTypeCell } from '../../../../../_molecules/variables-table/selectable-cell'
import {
  addWidgetVariableRow,
  readWidgetVariables,
  removeWidgetVariableRow,
  updateWidgetVariable,
  WIDGET_VARIABLE_CLASSES,
  type WidgetVariablesEdit,
} from './widget-variables-edit'

const helper = createColumnHelper<PLCVariable>()
const COLUMNS = [
  helper.accessor('name', { cell: EditableNameCell }),
  helper.accessor('class', { cell: SelectableClassCell }),
  helper.accessor('type', { cell: SelectableTypeCell }),
  helper.accessor('initialValue', { cell: EditableInitialValueCell }),
]
const BOX =
  'flex h-8 min-w-0 items-center overflow-hidden rounded-md border border-neutral-200 bg-white font-caption text-xs dark:border-neutral-850 dark:bg-neutral-950'
/** A cell turns into its text field on a click: the field takes the focus at once, so one click edits it. */
const focusField = (event: MouseEvent<HTMLDivElement>) => {
  const box = event.currentTarget
  setTimeout(() => box.querySelector('input')?.focus(), 0)
}
const CAPTION = 'w-12 shrink-0 font-caption text-[11px] text-neutral-850 dark:text-neutral-400'

export function WidgetVariablesTable(props: {
  /** The widget block's text. */
  source: string
  isWidget: (type: string) => boolean
  disabled: boolean
  /** Applies an edit of the block; false when it was refused. */
  onEdit: (edit: WidgetVariablesEdit) => boolean
}) {
  const pous = useOpenPLCStore((s) => s.project.data.pous)
  const dataTypes = useOpenPLCStore((s) => s.project.data.dataTypes)
  const libraries = useOpenPLCStore((s) => s.libraries)
  const context = useMemo(() => buildTypeContext(pous, dataTypes, libraries), [pous, dataTypes, libraries])
  const { source, isWidget } = props
  const read = useMemo(() => readWidgetVariables(source, context, isWidget), [source, context, isWidget])
  const data = useMemo(() => read?.all ?? [], [read])
  // A refused edit leaves the text as it was: the cells are drawn anew so they show it again.
  const [refused, setRefused] = useState(0)
  // A cell may make two updates in one tick: each is made from the text the one before it left.
  const latest = useRef(source)
  latest.current = source
  const table = useReactTable({
    data,
    columns: COLUMNS,
    getCoreRowModel: getCoreRowModel(),
    meta: {
      variableClasses: WIDGET_VARIABLE_CLASSES,
      noArrayType: true,
      updateData: (row, column, value) => {
        // An earlier update of this tick may have moved the variable: it is found again by its name.
        const name = data[row]?.name
        const moved =
          latest.current === source
            ? row
            : (readWidgetVariables(latest.current, context, isWidget)?.all.findIndex((v) => v.name === name) ?? -1)
        const edit = updateWidgetVariable(latest.current, context, moved < 0 ? row : moved, { [column]: value })
        if (edit.ok && edit.source === latest.current) return { ok: true }
        const done = props.onEdit(edit)
        if (done && edit.ok) latest.current = edit.source
        if (!done) setRefused((n) => n + 1)
        return edit.ok ? { ok: done } : { ok: false, title: edit.title ?? 'Not changed', message: edit.message }
      },
    },
  })
  if (!read)
    return (
      <p className={CAPTION.replace('w-12 shrink-0 ', '')}>Fix the block in the code view to edit its variables.</p>
    )
  const shown = new Set(read.shown)
  const rows = table.getRowModel().rows.filter((row) => shown.has(row.index))
  return (
    <fieldset disabled={props.disabled} className='flex min-w-0 flex-col gap-2' data-testid='hmi-widget-variables'>
      {rows.map((row) => {
        const cells = new Map(row.getVisibleCells().map((cell) => [cell.column.id, cell]))
        const cell = (id: string) => {
          const found = cells.get(id)
          return found ? flexRender(found.column.columnDef.cell, { ...found.getContext(), selected: true }) : null
        }
        const name = row.original.name
        return (
          <div
            key={`${name}-${refused}`}
            className='relative flex flex-col gap-1 rounded-md border border-neutral-200 px-2 pb-2 pt-7 dark:border-neutral-850'
            data-testid={`hmi-widget-variable-row-${name}`}
          >
            <button
              type='button'
              aria-label={`Delete ${name}`}
              title={`Delete ${name}`}
              data-testid={`hmi-widget-variable-delete-${name}`}
              onClick={() => props.onEdit(removeWidgetVariableRow(source, context, row.index))}
              className='absolute right-1 top-1 flex h-5 w-5 items-center justify-center rounded text-neutral-700 hover:bg-neutral-100 hover:text-red-500 dark:text-neutral-400 dark:hover:bg-neutral-850'
            >
              <TrashIcon />
            </button>
            <div className='flex items-center gap-1'>
              <span className={CAPTION}>Name</span>
              <div className={`${BOX} flex-1`} data-testid={`hmi-widget-variable-name-${name}`} onClick={focusField}>
                {cell('name')}
              </div>
            </div>
            <div className='flex items-center gap-1'>
              <span className={CAPTION}>Class</span>
              <div className={`${BOX} flex-1`} data-testid={`hmi-widget-variable-class-${name}`}>
                {cell('class')}
              </div>
            </div>
            <div className='flex items-center gap-1'>
              <span className={CAPTION}>Type</span>
              <div className={`${BOX} flex-1`} data-testid={`hmi-widget-variable-type-${name}`}>
                {cell('type')}
              </div>
            </div>
            <div className='flex items-center gap-1'>
              <span className={CAPTION}>Initial</span>
              <div className={`${BOX} flex-1`} data-testid={`hmi-widget-variable-initial-${name}`} onClick={focusField}>
                {cell('initialValue')}
              </div>
            </div>
          </div>
        )
      })}
      <button
        type='button'
        data-testid='hmi-widget-variable-new'
        onClick={() => props.onEdit(addWidgetVariableRow(source, context))}
        className='self-start font-caption text-xs font-medium text-brand-medium hover:text-brand-medium-dark disabled:opacity-50'
      >
        + Variable
      </button>
    </fieldset>
  )
}
