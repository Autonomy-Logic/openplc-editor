import { createHash } from 'node:crypto'

import type {
  DescriptionRowStore,
  DescriptionStoredRow,
} from '@root/middleware/shared/ports/device-description-repository'

/**
 * An in-memory description row store and what it observed.
 *
 * @property store - The row store; it only keeps what it is given and has a scope.
 * @property rows - The stored rows, in insertion order.
 * @property xml - The stored XML text by row id.
 * @property events - Every store call in call order: `list`, `insert:<id>`, `update:<id>`, `remove:<id>`, `clear`.
 * @property updated - A copy of each row passed to `update`, in call order.
 * @property lists - Returns the number of `list` calls so far.
 * @property xmlReads - Returns the number of `readXml` calls so far for the given id, or for every id without one.
 * @property changeScope - Calls the listener subscribed through `onScopeChanged`, if any.
 */
export interface MemoryRowStore<S> {
  store: DescriptionRowStore<S>
  rows: DescriptionStoredRow<S>[]
  xml: Map<string, string>
  events: string[]
  updated: DescriptionStoredRow<S>[]
  lists(): number
  xmlReads(id?: string): number
  changeScope(): void
}

/**
 * Creates an in-memory description row store that keeps copies of what it is given and records every call.
 *
 * @param options.seed - Rows, each with its XML when given, stored before the first call.
 * @param options.keepXml - Leave the XML of removed and cleared rows readable.
 * @returns The store, its rows and XML, and its recorded observations.
 */
export function createMemoryRowStore<S>(
  options: { seed?: ReadonlyArray<{ row: DescriptionStoredRow<S>; xml?: string }>; keepXml?: boolean } = {},
): MemoryRowStore<S> {
  const seed = options.seed ?? []
  const rows: DescriptionStoredRow<S>[] = seed.map(({ row }) => ({ ...row }))
  const xml = new Map<string, string>()
  for (const { row, xml: text } of seed) if (text !== undefined) xml.set(row.id, text)
  const events: string[] = []
  const updated: DescriptionStoredRow<S>[] = []
  const reads: string[] = []
  let lists = 0
  let scopeListener: (() => void) | null = null
  const indexOf = (id: string): number => rows.findIndex((row) => row.id === id)
  const store: DescriptionRowStore<S> = {
    list: () => {
      lists++
      events.push('list')
      return Promise.resolve(rows.map((row) => ({ ...row })))
    },
    insert: (row, text) => {
      events.push(`insert:${row.id}`)
      rows.push({ ...row })
      xml.set(row.id, text)
      return Promise.resolve({ ...row })
    },
    update: (row) => {
      events.push(`update:${row.id}`)
      updated.push({ ...row })
      const index = indexOf(row.id)
      if (index !== -1) rows.splice(index, 1, { ...row })
      return Promise.resolve()
    },
    remove: (id) => {
      events.push(`remove:${id}`)
      const index = indexOf(id)
      if (index !== -1) rows.splice(index, 1)
      if (!options.keepXml) xml.delete(id)
      return Promise.resolve()
    },
    clear: () => {
      events.push('clear')
      rows.length = 0
      if (!options.keepXml) xml.clear()
      return Promise.resolve()
    },
    readXml: (id) => {
      reads.push(id)
      const text = xml.get(id)
      return text === undefined ? Promise.reject(new Error('XML file not found')) : Promise.resolve(text)
    },
    onScopeChanged: (listener) => {
      scopeListener = listener
      return () => {
        scopeListener = null
      }
    },
  }
  return {
    store,
    rows,
    xml,
    events,
    updated,
    lists: () => lists,
    xmlReads: (id) => (id === undefined ? reads.length : reads.filter((readId) => readId === id).length),
    changeScope: () => scopeListener?.(),
  }
}

/** A description row store whose every operation rejects with `new Error(message)`; it has no scope. */
export function failingRowStore<S>(message: string): DescriptionRowStore<S> {
  const fail = (): Promise<never> => Promise.reject(new Error(message))
  return { list: fail, insert: fail, update: fail, remove: fail, clear: fail, readXml: fail }
}

/** The SHA-256 hex digest of the UTF-8 bytes of `text`. */
export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** The first argument of every call of a console spy, as text. */
export function loggedFirstArgs(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((call) => String(call[0]))
}
