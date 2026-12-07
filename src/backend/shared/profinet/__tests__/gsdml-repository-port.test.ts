import type { GsdmlPort, GsdmlRepositoryItem } from '@root/middleware/shared/ports/gsdml-port'
import type {
  GsdmlParseRequest,
  GsdmlParserMechanism,
  GsdmlRepositorySummary,
  GsdmlStoredRow,
} from '@root/middleware/shared/ports/gsdml-repository-mechanisms'

import {
  createMemoryRowStore,
  failingRowStore,
  sha256,
} from '../../device-description/__tests__/fixtures/memory-row-store'
import { createGsdmlRepositoryPort, GSDML_SUMMARY_VERSION, parseGsdml, runGsdmlParseOp } from '../index'
import { catalogOf, expectError, readGsdmlFixture } from './fixtures/gsdml-fixtures'

const MODULAR = readGsdmlFixture('modular-head.gsdml.xml')
const COMPACT = readGsdmlFixture('compact-head.gsdml.xml')
const LOGBOOK = readGsdmlFixture('logbook.gsdml.xml')
const BASE = readGsdmlFixture('structural-base.gsdml.xml')
const NEWER = readGsdmlFixture('newer-version.gsdml.xml')
const WRONG_ROOT = readGsdmlFixture('structural', 'wrong-root.gsdml.xml')
const XXE = readGsdmlFixture('attack', 'xxe-system.gsdml.xml')

const OLD_TIME = '2026-01-01T00:00:00.000Z'

/** The summary the shared parser gives a text; throws when the parser rejects the text. */
function summaryOf(xml: string) {
  const response = runGsdmlParseOp({ op: 'summary', xml })
  if (response.op !== 'summary' || !response.result.success) throw new Error('Expected a GSDML summary')
  return response.result.summary
}

/** The real shared parser behind a thread boundary: answers with a structured clone and records every request. */
function threadParser() {
  const requests: GsdmlParseRequest[] = []
  const parser: GsdmlParserMechanism = {
    run: (request) => {
      requests.push(request)
      return Promise.resolve(structuredClone(runGsdmlParseOp(request)))
    },
  }
  const runs = (op: GsdmlParseRequest['op']): number => requests.filter((request) => request.op === op).length
  return { parser, requests, runs }
}

/** A parser that answers each request with the response of the other op. */
function swappedParser(): GsdmlParserMechanism {
  return {
    run: (request) =>
      Promise.resolve(
        runGsdmlParseOp(
          request.op === 'summary' ? { op: 'catalog', xml: request.xml } : { op: 'summary', xml: request.xml },
        ),
      ),
  }
}

/** A parser whose thread fails every request with `message`. */
function crashingParser(message: string): GsdmlParserMechanism {
  return { run: () => Promise.reject(new Error(message)) }
}

/** A row stored by the current summary version, carrying the summary of `summarized`. */
function currentRow(id: string, summarized: string): GsdmlStoredRow {
  return {
    id,
    filename: `${id}.xml`,
    loadedAt: OLD_TIME,
    contentHash: sha256(summarized),
    summaryVersion: GSDML_SUMMARY_VERSION,
    summary: summaryOf(summarized),
  }
}

/** Imports a file that must be stored as a new item, and returns the item. */
async function importItem(port: GsdmlPort, filename: string, xml: string): Promise<GsdmlRepositoryItem> {
  const result = await port.importFile(filename, xml)
  if (!result.success) throw new Error(result.error)
  if (result.item === undefined) throw new Error(`${filename} was taken as a duplicate`)
  return result.item
}

/** Loads the catalog of an item that must load. */
async function loadedCatalog(port: GsdmlPort, itemId: string) {
  const result = await port.loadCatalog(itemId)
  if (!result.success) throw new Error(result.error)
  return result.catalog
}

describe('GSDML repository port: importFile', () => {
  it('sends the file to the parser as one summary request with the text verbatim', async () => {
    const thread = threadParser()
    const port = createGsdmlRepositoryPort({
      parser: thread.parser,
      store: createMemoryRowStore<GsdmlRepositorySummary>().store,
    })

    await port.importFile('modular-head.xml', MODULAR)

    expect(thread.requests).toEqual([{ op: 'summary', xml: MODULAR }])
  })

  it('rejects a structurally invalid file with the parser reason and stores nothing', async () => {
    const { store, rows, xml } = createMemoryRowStore<GsdmlRepositorySummary>()
    const port = createGsdmlRepositoryPort({ parser: threadParser().parser, store })

    const result = await port.importFile('wrong-root.xml', WRONG_ROOT)

    expect(result).toEqual({ success: false, error: expectError(parseGsdml(WRONG_ROOT)) })
    expect(rows).toEqual([])
    expect(xml.size).toBe(0)
  })

  it('rejects a file declaring an external entity with the parser reason and stores nothing', async () => {
    const { store, rows, xml } = createMemoryRowStore<GsdmlRepositorySummary>()
    const port = createGsdmlRepositoryPort({ parser: threadParser().parser, store })

    const result = await port.importFile('xxe.xml', XXE)

    expect(result).toEqual({ success: false, error: expectError(parseGsdml(XXE)) })
    expect(rows).toEqual([])
    expect(xml.size).toBe(0)
  })

  it('rejects a parser response to another op as unexpected and stores nothing', async () => {
    const { store, rows } = createMemoryRowStore<GsdmlRepositorySummary>()
    const port = createGsdmlRepositoryPort({ parser: swappedParser(), store })

    const result = await port.importFile('modular-head.xml', MODULAR)

    expect(result).toEqual({ success: false, error: 'Unexpected GSDML parser response' })
    expect(rows).toEqual([])
  })

  it('reports a parser thread failure with its message', async () => {
    const port = createGsdmlRepositoryPort({
      parser: crashingParser('worker crashed'),
      store: createMemoryRowStore<GsdmlRepositorySummary>().store,
    })

    expect(await port.importFile('modular-head.xml', MODULAR)).toEqual({ success: false, error: 'worker crashed' })
  })

  it('reports a parser thread failure without a message as Failed to parse GSDML file', async () => {
    const port = createGsdmlRepositoryPort({
      parser: crashingParser(''),
      store: createMemoryRowStore<GsdmlRepositorySummary>().store,
    })

    expect(await port.importFile('modular-head.xml', MODULAR)).toEqual({
      success: false,
      error: 'Failed to parse GSDML file',
    })
  })
})

describe('GSDML repository port: loadRepository', () => {
  it('stores each re-parsed row with the current summary version and its content hash', async () => {
    const { store, updated } = createMemoryRowStore<GsdmlRepositorySummary>({
      seed: [
        {
          row: { ...currentRow('older', COMPACT), contentHash: 'stale', summaryVersion: GSDML_SUMMARY_VERSION - 1 },
          xml: MODULAR,
        },
        { row: { id: 'legacy', filename: 'legacy.xml', loadedAt: OLD_TIME }, xml: LOGBOOK },
      ],
    })

    await createGsdmlRepositoryPort({ parser: threadParser().parser, store }).loadRepository()

    expect(updated).toEqual([
      {
        id: 'older',
        filename: 'older.xml',
        loadedAt: OLD_TIME,
        contentHash: sha256(MODULAR),
        summaryVersion: GSDML_SUMMARY_VERSION,
        summary: summaryOf(MODULAR),
      },
      {
        id: 'legacy',
        filename: 'legacy.xml',
        loadedAt: OLD_TIME,
        contentHash: sha256(LOGBOOK),
        summaryVersion: GSDML_SUMMARY_VERSION,
        summary: summaryOf(LOGBOOK),
      },
    ])
  })
})

describe('GSDML repository port: loadCatalog', () => {
  it('returns the catalog the shared parser reads from the stored XML', async () => {
    const port = createGsdmlRepositoryPort({
      parser: threadParser().parser,
      store: createMemoryRowStore<GsdmlRepositorySummary>().store,
    })
    const item = await importItem(port, 'modular-head.xml', MODULAR)

    expect(await port.loadCatalog(item.id)).toEqual({ success: true, catalog: catalogOf(MODULAR) })
  })

  it('sends the stored XML to the parser as one catalog request, verbatim', async () => {
    const { store } = createMemoryRowStore<GsdmlRepositorySummary>({
      seed: [{ row: currentRow('stored', MODULAR), xml: MODULAR }],
    })
    const thread = threadParser()

    await createGsdmlRepositoryPort({ parser: thread.parser, store }).loadCatalog('stored')

    expect(thread.requests).toEqual([{ op: 'catalog', xml: MODULAR }])
  })

  it('serves a second call for the same item from its cache, without running the parser again', async () => {
    const thread = threadParser()
    const port = createGsdmlRepositoryPort({
      parser: thread.parser,
      store: createMemoryRowStore<GsdmlRepositorySummary>().store,
    })
    const item = await importItem(port, 'modular-head.xml', MODULAR)
    await loadedCatalog(port, item.id)

    const second = await port.loadCatalog(item.id)

    expect(second).toEqual({ success: true, catalog: catalogOf(MODULAR) })
    expect(thread.runs('catalog')).toBe(1)
  })

  it('returns the cached catalog itself, not a copy', async () => {
    const port = createGsdmlRepositoryPort({
      parser: threadParser().parser,
      store: createMemoryRowStore<GsdmlRepositorySummary>().store,
    })
    const item = await importItem(port, 'modular-head.xml', MODULAR)

    const first = await loadedCatalog(port, item.id)
    const second = await loadedCatalog(port, item.id)

    expect(second).toBe(first)
  })

  it('keeps the catalogs of the four most recently used items and parses an evicted one again', async () => {
    const thread = threadParser()
    const port = createGsdmlRepositoryPort({
      parser: thread.parser,
      store: createMemoryRowStore<GsdmlRepositorySummary>().store,
    })
    const [a, b, c, d, e] = [
      await importItem(port, 'a.xml', MODULAR),
      await importItem(port, 'b.xml', COMPACT),
      await importItem(port, 'c.xml', LOGBOOK),
      await importItem(port, 'd.xml', BASE),
      await importItem(port, 'e.xml', NEWER),
    ]
    for (const item of [a, b, c, d, a, e]) await loadedCatalog(port, item.id)
    expect(thread.runs('catalog')).toBe(5)

    for (const item of [a, c, d, e]) await loadedCatalog(port, item.id)
    expect(thread.runs('catalog')).toBe(5)

    expect(await port.loadCatalog(b.id)).toEqual({ success: true, catalog: catalogOf(COMPACT) })
    expect(thread.runs('catalog')).toBe(6)
  })

  it('returns the parse error of a stored file that no longer parses', async () => {
    const { store } = createMemoryRowStore<GsdmlRepositorySummary>({
      seed: [{ row: currentRow('broken', MODULAR), xml: WRONG_ROOT }],
    })

    const result = await createGsdmlRepositoryPort({ parser: threadParser().parser, store }).loadCatalog('broken')

    expect(result).toEqual({ success: false, error: expectError(parseGsdml(WRONG_ROOT)) })
  })

  it('reports a read failure without a message as Failed to load GSDML catalog', async () => {
    const port = createGsdmlRepositoryPort({ parser: threadParser().parser, store: failingRowStore('') })

    expect(await port.loadCatalog('any')).toEqual({ success: false, error: 'Failed to load GSDML catalog' })
  })

  it('rejects a parser response to another op as unexpected', async () => {
    const { store } = createMemoryRowStore<GsdmlRepositorySummary>({
      seed: [{ row: currentRow('stored', MODULAR), xml: MODULAR }],
    })

    const result = await createGsdmlRepositoryPort({ parser: swappedParser(), store }).loadCatalog('stored')

    expect(result).toEqual({ success: false, error: 'Unexpected GSDML parser response' })
  })

  it('reports a parser thread failure with its message', async () => {
    const { store } = createMemoryRowStore<GsdmlRepositorySummary>({
      seed: [{ row: currentRow('stored', MODULAR), xml: MODULAR }],
    })

    const result = await createGsdmlRepositoryPort({ parser: crashingParser('worker crashed'), store }).loadCatalog(
      'stored',
    )

    expect(result).toEqual({ success: false, error: 'worker crashed' })
  })
})

describe('GSDML repository port: catalog cache invalidation', () => {
  it('drops the catalog of a removed item: the next load runs the parser', async () => {
    const thread = threadParser()
    const port = createGsdmlRepositoryPort({
      parser: thread.parser,
      store: createMemoryRowStore<GsdmlRepositorySummary>({
        keepXml: true,
      }).store,
    })
    const item = await importItem(port, 'modular-head.xml', MODULAR)
    await loadedCatalog(port, item.id)

    expect(await port.removeItem(item.id)).toEqual({ success: true })
    await loadedCatalog(port, item.id)

    expect(thread.runs('catalog')).toBe(2)
  })

  it('keeps the cached catalogs of the other items when one item is removed', async () => {
    const thread = threadParser()
    const port = createGsdmlRepositoryPort({
      parser: thread.parser,
      store: createMemoryRowStore<GsdmlRepositorySummary>().store,
    })
    const removed = await importItem(port, 'modular-head.xml', MODULAR)
    const kept = await importItem(port, 'compact-head.xml', COMPACT)
    await loadedCatalog(port, removed.id)
    await loadedCatalog(port, kept.id)

    await port.removeItem(removed.id)
    await loadedCatalog(port, kept.id)

    expect(thread.runs('catalog')).toBe(2)
  })

  it('drops every cached catalog on clear: the next loads run the parser', async () => {
    const thread = threadParser()
    const port = createGsdmlRepositoryPort({
      parser: thread.parser,
      store: createMemoryRowStore<GsdmlRepositorySummary>({
        keepXml: true,
      }).store,
    })
    const first = await importItem(port, 'modular-head.xml', MODULAR)
    const second = await importItem(port, 'compact-head.xml', COMPACT)
    await loadedCatalog(port, first.id)
    await loadedCatalog(port, second.id)

    expect(await port.clearRepository()).toEqual({ success: true })
    await loadedCatalog(port, first.id)
    await loadedCatalog(port, second.id)

    expect(thread.runs('catalog')).toBe(4)
  })

  it('drops every cached catalog on a scope change: the next loads run the parser', async () => {
    const thread = threadParser()
    const { store, changeScope } = createMemoryRowStore<GsdmlRepositorySummary>()
    const port = createGsdmlRepositoryPort({ parser: thread.parser, store })
    const first = await importItem(port, 'modular-head.xml', MODULAR)
    const second = await importItem(port, 'compact-head.xml', COMPACT)
    await loadedCatalog(port, first.id)
    await loadedCatalog(port, second.id)

    changeScope()
    await loadedCatalog(port, first.id)
    await loadedCatalog(port, second.id)

    expect(thread.runs('catalog')).toBe(4)
  })
})
