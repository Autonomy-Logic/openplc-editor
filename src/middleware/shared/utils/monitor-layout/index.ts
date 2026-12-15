import type { MonitorTableRect, PLCMonitorLayout, PLCMonitorTable } from '../../ports/types'

export const DEFAULT_MONITOR_TABLE_SIZE = { width: 460, height: 260 }

export const MONITOR_TABLE_MIN_SIZE = { width: 260, height: 140 }

export function emptyMonitorLayout(): PLCMonitorLayout {
  return { tables: [] }
}

export function nextMonitorTableName(tables: PLCMonitorTable[]): string {
  let index = tables.length + 1
  const taken = (name: string) => tables.some((table) => table.name.toLowerCase() === name.toLowerCase())
  while (taken(`Table ${index}`)) index += 1
  return `Table ${index}`
}

export type CreateMonitorTableInput = {
  id: string
  name?: string
  x?: number
  y?: number
  width?: number
  height?: number
  entries?: string[]
}

export function createMonitorTable(layout: PLCMonitorLayout, input: CreateMonitorTableInput): PLCMonitorLayout {
  const table: PLCMonitorTable = {
    id: input.id,
    name: input.name?.trim() || nextMonitorTableName(layout.tables),
    entries: input.entries ?? [],
    x: Math.max(0, input.x ?? 0),
    y: Math.max(0, input.y ?? 0),
    width: Math.max(MONITOR_TABLE_MIN_SIZE.width, input.width ?? DEFAULT_MONITOR_TABLE_SIZE.width),
    height: Math.max(MONITOR_TABLE_MIN_SIZE.height, input.height ?? DEFAULT_MONITOR_TABLE_SIZE.height),
  }
  return { ...layout, tables: [...layout.tables, table] }
}

export function removeMonitorTable(layout: PLCMonitorLayout, id: string): PLCMonitorLayout {
  return { ...layout, tables: layout.tables.filter((table) => table.id !== id) }
}

function mapTable(
  layout: PLCMonitorLayout,
  id: string,
  update: (table: PLCMonitorTable) => PLCMonitorTable,
): PLCMonitorLayout {
  return { ...layout, tables: layout.tables.map((table) => (table.id === id ? update(table) : table)) }
}

export function renameMonitorTable(layout: PLCMonitorLayout, id: string, name: string): PLCMonitorLayout {
  const candidate = name.trim()
  if (candidate.length === 0) return layout
  return mapTable(layout, id, (table) => ({ ...table, name: candidate }))
}

export function moveMonitorTable(layout: PLCMonitorLayout, id: string, x: number, y: number): PLCMonitorLayout {
  return mapTable(layout, id, (table) => ({ ...table, x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)) }))
}

export function resizeMonitorTable(layout: PLCMonitorLayout, id: string, rect: MonitorTableRect): PLCMonitorLayout {
  return mapTable(layout, id, (table) => ({
    ...table,
    x: Math.max(0, Math.round(rect.x)),
    y: Math.max(0, Math.round(rect.y)),
    width: Math.max(MONITOR_TABLE_MIN_SIZE.width, Math.round(rect.width)),
    height: Math.max(MONITOR_TABLE_MIN_SIZE.height, Math.round(rect.height)),
  }))
}

/** A tag already in the table is not added twice, and the order the user dropped them in is kept. */
export function addEntriesToMonitorTable(layout: PLCMonitorLayout, id: string, entries: string[]): PLCMonitorLayout {
  return mapTable(layout, id, (table) => {
    const present = new Set(table.entries)
    const added = entries.filter((entry) => entry.length > 0 && !present.has(entry))
    return added.length === 0 ? table : { ...table, entries: [...table.entries, ...added] }
  })
}

export function removeEntryFromMonitorTable(layout: PLCMonitorLayout, id: string, entry: string): PLCMonitorLayout {
  return mapTable(layout, id, (table) => ({ ...table, entries: table.entries.filter((it) => it !== entry) }))
}

/** Drops entries whose tag the project no longer declares, so a renamed or deleted variable leaves no dead row. */
export function pruneMonitorLayout(layout: PLCMonitorLayout, knownKeys: ReadonlySet<string>): PLCMonitorLayout {
  return {
    ...layout,
    tables: layout.tables.map((table) => ({
      ...table,
      entries: table.entries.filter((entry) => knownKeys.has(entry)),
    })),
  }
}

export function monitorLayoutHasEntries(layout: PLCMonitorLayout): boolean {
  return layout.tables.some((table) => table.entries.length > 0)
}

/** Free spot for a new table, laid out left to right and wrapped at the canvas width. */
export function nextMonitorTablePosition(tables: PLCMonitorTable[], canvasWidth: number): { x: number; y: number } {
  const gap = 16
  const step = DEFAULT_MONITOR_TABLE_SIZE.width + gap
  const perRow = Math.max(1, Math.floor(Math.max(canvasWidth, step) / step))
  const index = tables.length
  return {
    x: gap + (index % perRow) * step,
    y: gap + Math.floor(index / perRow) * (DEFAULT_MONITOR_TABLE_SIZE.height + gap),
  }
}
