// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * STruC++ LSP service orchestrator.
 *
 * Thin adapter over `lsp-shared/startLanguageService`.  The shared
 * layer owns the worker + jsonrpc transport, the LSP handshake,
 * Monaco provider registration, the diagnostics-to-markers pipe,
 * and the semantic-tokens registration.  This file supplies the
 * ST-specific configuration:
 *
 *   - Worker URL resolution (`strucpp/dist/browser-server.js?url`
 *     under webpack; injected for tests).
 *   - Provider hooks: the `pouvars://` URI rewrite (variables-text
 *     view targets a different LSP doc than its Monaco model);
 *     definition targets mapped onto the document mirror.
 *   - Navigation into the Zustand store / graphical editor, run from
 *     the editor opener and outline activation only — never while
 *     a definition is merely being resolved.
 *   - Diagnostics mirror onto the `pouvars://` model so var-block
 *     errors surface in the variables editor too, replayed when that
 *     model mounts after the last publish.
 *   - Semantic-tokens viewport clip for the variables-text view.
 *   - The `strucpp/loadStlibBuffer` custom RPC + post-initialize
 *     stlib push, plus the public `refreshStlibs()` method.
 *
 * Lifetime is the application's lifetime; started once at boot,
 * disposed only at shutdown.
 */

import type * as monaco from 'monaco-editor'
import {
  type CompletionItem as LspCompletionItem,
  type CompletionList,
  CompletionRequest,
  type Diagnostic,
  type MessageConnection,
} from 'vscode-languageserver-protocol'

import type { OpenPLCStore } from '../../store'
import { targetCapabilitiesOf } from '../../store/slices/device/selectors'
import { dataTypeLineSpans, serializeDataTypeToText } from '../../utils/PLC/data-type-serializer'
import { serializePouScopeForQuery } from '../../utils/PLC/pou-signature-serializer'
import {
  createLspDocumentMirror,
  getBodyLineOffset,
  type LanguageService,
  lspDiagnosticToMonaco,
  type NavigateToTarget,
  registerDefinitionOpener,
  shiftSemanticTokensToBody,
  startLanguageService,
} from '../lsp-shared'
import { parseScopedCompletionType } from './completion-type'
import { mapStDefinitionLocation } from './definition-locations'
import { diagnosticsInSpan, dtViewLineOffset, dtViewSpan, dtViewWindow } from './dtview-context'
import { redirectNavTargetToStore } from './goto-definition-redirect'
import { redirectToGraphicalPou } from './graphical-redirect'
import { plcCompletionItems, projectPlcUnusablePous } from './plc-completions'
import { diagnosticsInVarBlocks, pouVarsTokenViewport } from './pouvars-context'
import { type PrintSemanticTokens, registerPrintSemanticTokensApi } from './print-tokens-api'
import { getSyncedDocumentText } from './project-sync'
import { registerScopedQueryApi, type ScopedCompletionItem } from './scoped-query'
import {
  DATA_TYPES_URI,
  DT_VIEW_FRAME_LINE_COUNT,
  dtViewUri,
  parseDtViewUri,
  parsePouUri,
  parsePouVarsUri,
  POU_DECLARATION_LINE_COUNT,
  pouUri,
  pouVarsUri,
  type StLspService,
  type StLspStartOptions,
} from './types'

const ST_LANGUAGE_ID = 'st'
const ST_WORKER_NAME = 'strucpp-lsp'
const MARKER_OWNER = 'strucpp-lsp'
const DIAGNOSTIC_SOURCE = 'strucpp'

/**
 * Custom RPC matching `LoadStlibBufferRequestType` in
 * strucpp/vscode-extension/server/src/server-browser.ts.
 */
const LOAD_STLIB_BUFFER = 'strucpp/loadStlibBuffer'

interface LoadStlibBufferParams {
  sourceLabel: string
  payload: string | { type: 'buffer'; bytes: number[] }
}

import { resolveStLspContext } from './resolve-context'

/**
 * True while a `.dt` model's text still matches what the store would
 * serialise for that type.  An uncommitted edit breaks the match, and
 * tokens resolved against the aggregate document would then be painted
 * onto text they don't describe — wrong colours, and columns past the
 * end of shorter lines.
 */
function dtViewMatchesStore(store: OpenPLCStore, dtName: string, monacoApi: typeof monaco): boolean {
  const dataType = store.getState().project.data.dataTypes.find((d) => d.name === dtName)
  if (!dataType) return false
  const model = monacoApi.editor.getModels().find((m) => m.uri.toString() === dtViewUri(dtName))
  if (!model) return false
  return model.getValue() === serializeDataTypeToText(dataType)
}

let lastDataTypeDiagnostics: Diagnostic[] = []

/** Fan the aggregate doc's diagnostics out to every mounted `.dt` model. */
function applyDataTypeDiagnostics(
  store: OpenPLCStore,
  monacoApi: typeof monaco,
  markerOwner: string,
  defaultSource: string,
): void {
  for (const [name, span] of dataTypeLineSpans(store.getState().project.data.dataTypes)) {
    const model = monacoApi.editor.getModels().find((m) => m.uri.toString() === dtViewUri(name))
    if (!model) continue
    monacoApi.editor.setModelMarkers(
      model,
      markerOwner,
      diagnosticsInSpan(lastDataTypeDiagnostics, span).map((d) =>
        lspDiagnosticToMonaco(d, monacoApi, dtViewLineOffset(span), defaultSource),
      ),
    )
  }
}

/** Last diagnostics strucpp published per POU document, keyed by LSP URI. */
const lastPouDiagnostics = new Map<string, Diagnostic[]>()

/**
 * Mirror the VAR-block slice of a POU's diagnostics onto its `pouvars://`
 * model, if mounted. strucpp publishes against the `pou://` / `stub://`
 * document, so the slice is re-emitted shifted to the view's frame.
 */
function applyPouVarsDiagnostics(
  store: OpenPLCStore,
  monacoApi: typeof monaco,
  pouName: string,
  markerOwner: string,
  defaultSource: string,
): void {
  const model = monacoApi.editor.getModels().find((m) => m.uri.toString() === pouVarsUri(pouName))
  if (!model) return
  const { lspUri } = resolveStLspContext(store, pouVarsUri(pouName))
  const diagnostics = diagnosticsInVarBlocks(lastPouDiagnostics.get(lspUri) ?? [], getBodyLineOffset(lspUri))
  monacoApi.editor.setModelMarkers(
    model,
    markerOwner,
    diagnostics.map((d) => lspDiagnosticToMonaco(d, monacoApi, POU_DECLARATION_LINE_COUNT, defaultSource)),
  )
}

export function startStLsp(opts: StLspStartOptions): StLspService {
  const { store, stlibSource, monaco: monacoApi, workerUrlOverride, onCrash, extraStlibs } = opts

  // Resolve the worker URL.  The require lives inside the function
  // so the bundler probe never runs under test (jsdom test envs
  // don't ship the asset).
  let workerUrl = workerUrlOverride
  if (!workerUrl) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const moduleExports = require('strucpp/dist/browser-server.js?url') as { default: string } | string
    workerUrl = typeof moduleExports === 'string' ? moduleExports : moduleExports.default
  }

  let serviceConnection: MessageConnection | null = null

  // Every document the worker sees, as a model Monaco can preview.
  const mirror = monacoApi ? createLspDocumentMirror(monacoApi) : null

  // Graphical stubs open their editor; everything else goes through the store.
  const navigateToStore: NavigateToTarget = (target) =>
    redirectToGraphicalPou(store, target.uri) || redirectNavTargetToStore(store, target)

  const sharedService: LanguageService = startLanguageService({
    languageId: ST_LANGUAGE_ID,
    workerName: ST_WORKER_NAME,
    workerUrl,
    ...(monacoApi ? { monaco: monacoApi } : {}),

    // Provider configuration
    completionTriggerCharacters: ['.', ':'],
    signatureHelpTriggerCharacters: ['(', ','],
    resolveLspContext: (modelUri) => resolveStLspContext(store, modelUri),
    getLspDocumentText: getSyncedDocumentText,
    filterCompletionItems: (lspUri, items) => {
      const state = store.getState()
      const unusable = projectPlcUnusablePous({
        pouRequirements: state.pouRequirements,
        bundledLibraryNames: state.bundledLibraryNames,
        enabledLibraries: state.enabledLibraries,
        capabilities: targetCapabilitiesOf(state),
      })
      return plcCompletionItems(lspUri, items, unusable)
    },
    mapDefinitionLocation: mapStDefinitionLocation,
    navigateOutline: navigateToStore,

    // Rename intentionally not configured.  Default capabilities
    // advertise prepareSupport, but no Monaco rename provider is
    // registered — see comment in `lsp-shared/providers.ts`.

    // Semantic-tokens viewport: variables-text view clips to the
    // VAR-block region, minus the lines its buffer has drifted on;
    // body editors keep everything from the body line onwards.
    resolveSemanticTokensViewport: (lspUri, modelUri, lineOffset) => {
      const dtName = parseDtViewUri(modelUri)
      if (dtName !== null) {
        const span = dtViewSpan(store.getState().project.data.dataTypes, dtName)
        // Empty window while the buffer is uncommitted: no colours beats
        // colours describing the previous text.
        if (!span || !monacoApi || !dtViewMatchesStore(store, dtName, monacoApi)) {
          return { startLine: 0, endLineExclusive: 0 }
        }
        return { ...dtViewWindow(span), outputStartLine: DT_VIEW_FRAME_LINE_COUNT }
      }
      if (parsePouVarsUri(modelUri) !== null) {
        const model = monacoApi?.editor.getModels().find((m) => m.uri.toString() === modelUri)
        return pouVarsTokenViewport(model?.getValue(), getSyncedDocumentText(lspUri), getBodyLineOffset(lspUri))
      }
      return { startLine: lineOffset, endLineExclusive: Number.POSITIVE_INFINITY }
    },

    // Diagnostics configuration
    markerOwner: MARKER_OWNER,
    diagnosticSource: DIAGNOSTIC_SOURCE,
    diagnosticsMirror: (params, ctx) => {
      // Same trick for the aggregate datatypes doc: strucpp publishes
      // against one URI, but each type renders in its own `.dt` view.
      if (params.uri === DATA_TYPES_URI) {
        // Replayed whenever a `.dt` model mounts later — the mirror is
        // event-driven, so a model created after the last publish would
        // otherwise show no markers at all.
        lastDataTypeDiagnostics = params.diagnostics
        applyDataTypeDiagnostics(store, ctx.monacoApi, ctx.markerOwner, ctx.defaultSource)
        return
      }
      // Mirror VAR-block diagnostics onto the variables-text editor for
      // the same POU. Cached so a `pouvars://` model created after this
      // publish still gets its markers.
      const parsed = parsePouUri(params.uri)
      if (!parsed) return
      lastPouDiagnostics.set(params.uri, params.diagnostics)
      applyPouVarsDiagnostics(store, ctx.monacoApi, parsed.name, ctx.markerOwner, ctx.defaultSource)
    },

    // Lifecycle hooks
    beforeListen: (connection) => {
      serviceConnection = connection
    },
    postInitialize: async ({ connection }) => {
      await pushAllStlibs(connection)
    },
    ...(onCrash ? { onCrash } : {}),
  })

  // A partial view's colours and markers come from a document it does not
  // own, so a change there leaves the model's own text untouched and Monaco
  // never re-queries on its own. Re-drive both from the store instead.
  const viewSyncDisposables: Array<() => void> = []
  if (monacoApi) {
    const api = monacoApi
    const hasDtViewModel = () => api.editor.getModels().some((m) => parseDtViewUri(m.uri.toString()) !== null)
    const mountedPouVarsNames = () =>
      api.editor
        .getModels()
        .map((m) => parsePouVarsUri(m.uri.toString()))
        .filter((name): name is string => name !== null)
    viewSyncDisposables.push(
      store.subscribe(
        (state) => state.project.data.dataTypes,
        () => {
          // `refresh()` re-tokenises every ST model in the language, so it
          // must not fire for a datatype edit made with no `.dt` view open.
          if (!hasDtViewModel()) return
          sharedService.refreshSemanticTokens()
          applyDataTypeDiagnostics(store, api, MARKER_OWNER, DIAGNOSTIC_SOURCE)
        },
      ),
      store.subscribe(
        (state) => state.project.data.pous,
        (pous, previous) => {
          // Every body keystroke lands here too; only a VAR-block change on
          // a POU whose variables view is mounted is worth the re-tokenise.
          const varsChanged = mountedPouVarsNames().some((name) => {
            const pou = pous.find((p) => p.name === name)
            const prev = previous.find((p) => p.name === name)
            return (
              pou?.interface?.variables !== prev?.interface?.variables || pou?.body.language !== prev?.body.language
            )
          })
          if (varsChanged) sharedService.refreshSemanticTokens()
        },
      ),
    )
    const onModelAdded = api.editor.onDidCreateModel((model) => {
      const uri = model.uri.toString()
      if (parseDtViewUri(uri) !== null) applyDataTypeDiagnostics(store, api, MARKER_OWNER, DIAGNOSTIC_SOURCE)
      const varsPou = parsePouVarsUri(uri)
      if (varsPou !== null) applyPouVarsDiagnostics(store, api, varsPou, MARKER_OWNER, DIAGNOSTIC_SOURCE)
    })
    viewSyncDisposables.push(() => onModelAdded.dispose())
    const opener = registerDefinitionOpener(api, navigateToStore)
    viewSyncDisposables.push(() => opener.dispose())
  }

  // ---------------------------------------------------------------------------
  // Scoped completion for the graphical (LD/FBD) editors.
  //
  // Synthesize a throwaway ST doc that puts `prefix` in the POU's scope,
  // ask strucpp for completions there, and return candidates carrying
  // their resolved IEC type. A fresh URI per call avoids races between
  // concurrent queries (many variable boxes validate at once).
  // ---------------------------------------------------------------------------
  const SCOPE_QUERY_MAX_ATTEMPTS = 2
  const SCOPE_QUERY_RETRY_MS = 120
  const SCOPE_QUERY_TIMEOUT_MS = 3000
  const SCOPE_QUERY_DEFERRED_CLOSE_MS = 8000
  const SCOPE_QUERY_TIMEOUT = Symbol('scope-query-timeout')
  const SCOPE_WARMUP_POLL_MS = 500
  const SCOPE_WARMUP_MAX_POLLS = 60
  // Delay the first warm-up probe so the project-sync didOpen flood (every POU
  // stub at boot) settles first — probing the worker while it's churning those
  // is what wedges it.
  const SCOPE_WARMUP_INITIAL_DELAY_MS = 3500
  let scopeQuerySeq = 0

  // Firing a scope query while the worker is still doing its initial project
  // analysis (cold) wedges it permanently. So we gate all component-driven
  // queries behind a warm-up: a single background prober (sequential, the only
  // querier while cold) keeps trying until the worker returns results, then
  // resolves `scopeWarmReady`. `completeInScope` awaits that before touching
  // the worker, so a screenful of boxes mounting cold just parks until warm
  // instead of stampeding the cold worker.
  let resolveScopeWarmReady: () => void = () => undefined
  const scopeWarmReady = new Promise<void>((resolve) => {
    resolveScopeWarmReady = resolve
  })

  // Opening a graphical editor mounts many variable boxes that each query at
  // once. The worker is single-threaded, so we (a) coalesce identical
  // in-flight queries and (b) serialize execution to one request at a time —
  // without this, a screenful of boxes floods the worker and stalls it.
  const inFlightScopeQueries = new Map<string, Promise<ScopedCompletionItem[]>>()
  let scopeQueryTail: Promise<unknown> = Promise.resolve()

  function runScopeQuerySerialized<T>(task: () => Promise<T>): Promise<T> {
    const result = scopeQueryTail.then(task, task)
    scopeQueryTail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  function normalizeCompletionItems(result: CompletionList | LspCompletionItem[] | null): ScopedCompletionItem[] {
    if (!result) return []
    const items = Array.isArray(result) ? result : result.items
    return items.map((item) => {
      const insertText =
        item.textEdit && 'newText' in item.textEdit ? item.textEdit.newText : (item.insertText ?? item.label)
      return {
        label: item.label,
        insertText,
        ...(parseScopedCompletionType(item.detail) !== undefined
          ? { type: parseScopedCompletionType(item.detail) }
          : {}),
        ...(item.kind !== undefined ? { kind: item.kind } : {}),
        ...(item.detail !== undefined ? { detail: item.detail } : {}),
      }
    })
  }

  async function requestOnce(
    connection: MessageConnection,
    uri: string,
    text: string,
    position: { line: number; character: number },
  ): Promise<ScopedCompletionItem[]> {
    sharedService.openDocument(uri, text)
    try {
      // Race against a timeout so a stalled worker request can never freeze
      // the caller (validation runs in component effects).
      const result = await Promise.race([
        connection.sendRequest(CompletionRequest.type, { textDocument: { uri }, position }),
        new Promise<typeof SCOPE_QUERY_TIMEOUT>((resolve) =>
          setTimeout(() => resolve(SCOPE_QUERY_TIMEOUT), SCOPE_QUERY_TIMEOUT_MS),
        ),
      ])
      if (result === SCOPE_QUERY_TIMEOUT) {
        // The worker is still analysing this doc — closing it now (mid-analysis)
        // wedges the worker. Defer the close until analysis has surely finished.
        setTimeout(() => sharedService.closeDocument(uri), SCOPE_QUERY_DEFERRED_CLOSE_MS)
        return []
      }
      // Completion returned → analysis settled → safe to close immediately.
      sharedService.closeDocument(uri)
      return normalizeCompletionItems(result)
    } catch {
      sharedService.closeDocument(uri)
      return []
    }
  }

  async function runScopeQuery(pouName: string, prefix: string): Promise<ScopedCompletionItem[]> {
    // Park until the worker is warm — querying it cold wedges it permanently.
    await scopeWarmReady
    const connection = serviceConnection
    if (!connection) return []
    const { project, projectActions } = store.getState()
    const pou = project.data.pous.find((p) => p.name === pouName)
    if (!pou) return []
    // Alias-bound locations must be resolved to literal `%…` addresses or the
    // query doc's VAR block fails to parse and strucpp returns no candidates
    // for the whole POU. See `serializePouScopeForQuery`.
    const aliasIndex = projectActions.getAliasIndex()

    // Once warm, fresh per-query docs resolve instantly; a single short retry
    // covers a rare transient miss. Each attempt uses a unique URI + unique
    // synthetic POU name so docs never collide.
    for (let attempt = 0; attempt < SCOPE_QUERY_MAX_ATTEMPTS; attempt += 1) {
      const id = (scopeQuerySeq += 1)
      const { text, position } = serializePouScopeForQuery(pou, prefix, id, aliasIndex)
      const uri = `inmemory://scopequery/${id}.st`
      const items = await requestOnce(connection, uri, text, position)
      if (items.length > 0) return items
      if (attempt < SCOPE_QUERY_MAX_ATTEMPTS - 1) {
        await new Promise((r) => setTimeout(r, SCOPE_QUERY_RETRY_MS))
      }
    }
    return []
  }

  function completeInScope(pouName: string, prefix: string): Promise<ScopedCompletionItem[]> {
    const key = `${pouName} ${prefix}`
    const existing = inFlightScopeQueries.get(key)
    if (existing) return existing
    const query = runScopeQuerySerialized(() => runScopeQuery(pouName, prefix)).finally(() => {
      inFlightScopeQueries.delete(key)
    })
    inFlightScopeQueries.set(key, query)
    return query
  }

  // Background warm-up: the ONLY querier while the worker is cold. Probes a
  // real POU sequentially until it returns results, then unblocks every parked
  // component query. Resolves anyway after a bounded number of polls so the
  // feature degrades to best-effort rather than hanging forever.
  async function warmUpScopeWorker(): Promise<void> {
    try {
      await sharedService.ready
    } catch {
      resolveScopeWarmReady()
      return
    }
    const connection = serviceConnection
    if (!connection) {
      resolveScopeWarmReady()
      return
    }
    await new Promise((r) => setTimeout(r, SCOPE_WARMUP_INITIAL_DELAY_MS))
    for (let poll = 0; poll < SCOPE_WARMUP_MAX_POLLS; poll += 1) {
      const { project, projectActions } = store.getState()
      const pou = project.data.pous[0]
      if (pou) {
        const id = (scopeQuerySeq += 1)
        const { text, position } = serializePouScopeForQuery(pou, '', id, projectActions.getAliasIndex())
        const uri = `inmemory://scopequery/warmup-${id}.st`
        const items = await requestOnce(connection, uri, text, position)
        if (items.length > 0) {
          resolveScopeWarmReady()
          return
        }
      }
      await new Promise((r) => setTimeout(r, SCOPE_WARMUP_POLL_MS))
    }
    resolveScopeWarmReady()
  }

  registerScopedQueryApi({ completeInScope })
  void warmUpScopeWorker()

  // ---------------------------------------------------------------------------
  // Print export — body-relative ST semantic tokens for an arbitrary POU.
  // See print-tokens-api.ts for why this registry exists.
  // ---------------------------------------------------------------------------
  async function requestBodySemanticTokens(pouName: string): Promise<PrintSemanticTokens | null> {
    const legend = sharedService.getSemanticTokensLegend()
    if (!legend) return null
    const uri = pouUri(pouName)
    let result: Awaited<ReturnType<typeof sharedService.requestSemanticTokens>>
    try {
      result = await sharedService.requestSemanticTokens(uri)
    } catch {
      return null
    }
    if (!result) return null
    const lineOffset = getBodyLineOffset(uri)
    return { legend, data: shiftSemanticTokensToBody(result.data, lineOffset) }
  }
  registerPrintSemanticTokensApi({ requestBodySemanticTokens })

  async function pushAllStlibs(connection: MessageConnection): Promise<void> {
    const sources = await stlibSource.listStlibs()
    // Honor the project's enabled-library set, plus the always-on
    // bundled archives.  The adapter returns every system-installed
    // archive; the project policy lives in the store.  Bundled libs
    // (e.g. the IEC standard FBs like `TON`) are tracked separately
    // in `bundledLibraryNames` and are intentionally absent from
    // `enabledLibraries`, so filtering on the latter alone would
    // starve the LSP of every standard symbol.
    const state = store.getState()
    const allowed = new Set([...state.enabledLibraries, ...state.bundledLibraryNames])
    const pushed = new Set<string>()
    for (const source of sources) {
      if (!allowed.has(source.name)) continue
      pushed.add(source.name)
      try {
        const payload = await stlibSource.readStlib(source.sourceLabel)
        await connection.sendRequest(LOAD_STLIB_BUFFER, {
          sourceLabel: source.sourceLabel,
          payload,
        } as LoadStlibBufferParams)
      } catch (err) {
        // One bad archive shouldn't starve the rest.  Surface
        // diagnostically — completion still works for the libraries
        // that did load.
        console.warn(`[strucpp-lsp] failed to load stlib "${source.sourceLabel}":`, err)
      }
    }
    if (!extraStlibs) return
    try {
      for (const extra of await extraStlibs())
        if (!pushed.has(extra.sourceLabel))
          await connection.sendRequest(LOAD_STLIB_BUFFER, extra satisfies LoadStlibBufferParams)
    } catch (err) {
      console.warn('[strucpp-lsp] failed to load the extra stlibs:', err)
    }
  }

  return {
    ready: sharedService.ready,

    refreshStlibs: async () => {
      try {
        await sharedService.ready
      } catch {
        return
      }
      const connection = serviceConnection
      if (!connection) return
      // Clear-then-repush so the worker's cache reflects the
      // current stlib set exactly.  Cheaper than diffing, and the
      // worker's per-archive parse is fast.
      try {
        await connection.sendRequest('strucpp/clearStlibCache')
      } catch {
        // Older worker bundles may not have this RPC yet — silent
        // fallback to "additive" semantics is acceptable.
      }
      await pushAllStlibs(connection)
    },

    openDocument(uri, content) {
      mirror?.set(uri, content)
      sharedService.openDocument(uri, content)
    },

    changeDocument(uri, content, externalVersion) {
      mirror?.set(uri, content)
      sharedService.changeDocument(uri, content, externalVersion)
    },

    closeDocument(uri) {
      mirror?.delete(uri)
      sharedService.closeDocument(uri)
    },

    dispose() {
      registerScopedQueryApi(null)
      registerPrintSemanticTokensApi(null)
      for (const off of viewSyncDisposables) off()
      viewSyncDisposables.length = 0
      lastDataTypeDiagnostics = []
      lastPouDiagnostics.clear()
      mirror?.dispose()
      sharedService.dispose()
    },
  }
}

export { getPrintSemanticTokensApi, type PrintSemanticTokens, type PrintSemanticTokensApi } from './print-tokens-api'
export {
  getScopedQueryApi,
  isValueCompletionKind,
  type ScopedCompletionItem,
  type ScopedQueryApi,
  splitExpression,
} from './scoped-query'
export type { StLspService, StLspStartOptions } from './types'
export { parsePouUri, POU_URI_SCHEME, pouUri, stubUri } from './types'
