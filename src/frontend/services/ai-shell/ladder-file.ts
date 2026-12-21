import { emitLdBody } from '../../../backend/shared/transpilers/st-transpiler/walker/ld'
import type { PLCPou, PLCVariable, RungLadderState } from '../../../middleware/shared/ports/types'
import { pouLabelSource } from '../../../middleware/shared/utils/ladder-layout/labels'
import type { OpenPLCStore } from '../../store'
import { buildWrittenRung, type RungTextContext, rungToText } from '../../store/slices/ladder/utils/rung-text'
import { LadderTextError, parseRungs, printRung, type RungText } from '../../utils/ladder-text/syntax'
import { parseGraphicalPouFromString, readGraphicalPouSections } from '../../utils/PLC/pou-text-parser'
import { serializeGraphicalPouWithBody } from '../../utils/PLC/pou-text-serializer'
import { createBlockSignatureResolver } from '../../utils/PLC/xml-parser/block-signatures'

/** A Ladder file the agent writes is refused above this size or rung count. */
export const MAX_LADDER_TEXT_BYTES = 1_000_000
export const MAX_LADDER_RUNGS = 5_000

export type LadderFileResult = { ok: true; content: string; variablesText: string } | { ok: false; reason: string }

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const isRung = (value: unknown): value is RungLadderState =>
  typeof value === 'object' &&
  value !== null &&
  'id' in value &&
  'nodes' in value &&
  Array.isArray(value.nodes) &&
  'edges' in value &&
  Array.isArray(value.edges)

/** The rungs of a stored Ladder body, without what is not a rung. */
export function ladderRungsOf(value: unknown): RungLadderState[] {
  if (typeof value !== 'object' || value === null || !('rungs' in value)) return []
  const rungs: unknown = value.rungs
  return Array.isArray(rungs) ? rungs.filter(isRung) : []
}

function contextFor(store: OpenPLCStore, pouName: string, variables: readonly PLCVariable[]): RungTextContext {
  const state = store.getState()
  const globals = state.project.data.configurations.resource.globalVariables
  return {
    variables: [...variables, ...globals],
    resolveBlock: createBlockSignatureResolver(state.project.data.pous, state.libraries.system, undefined),
    labelSource: { ...pouLabelSource(state.project.data, pouName), pouVariables: variables },
  }
}

/** The ST the compiler would emit for one rung: the body of a read-only rung. */
export function ladderRungSt(rung: RungLadderState): string {
  const nodes = rung.nodes.map((node) => ({
    id: node.id,
    type: node.type ?? '',
    position: node.position,
    data: node.data,
  }))
  const edges = rung.edges.map(({ id, source, target, sourceHandle, targetHandle }) => ({
    id,
    source,
    target,
    sourceHandle,
    targetHandle,
  }))
  try {
    return emitLdBody({ rungs: [{ ...rung, nodes, edges }] }).bodySt.trim()
  } catch (error) {
    return `(no Structured Text: ${errorText(error)})`
  }
}

const textOf = (rung: RungLadderState, context: RungTextContext): string =>
  printRung(rungToText(rung, context, () => ladderRungSt(rung)))

function lazy<T>(make: () => T): () => T {
  let value: { made: T } | undefined
  return () => (value ??= { made: make() }).made
}

/** The rungs of the Ladder body `value` of `pouName` as text, one block per rung, read against `variables`. */
export function ladderBodyText(
  store: OpenPLCStore,
  pouName: string,
  variables: readonly PLCVariable[],
  value: unknown,
): string {
  const context = lazy(() => contextFor(store, pouName, variables))
  return ladderRungsOf(value)
    .map((rung) => textOf(rung, context()))
    .join('\n')
}

/** The Ladder POU file as the agent sees it: declarations as written, then one text block per rung. */
export function ladderFileText(store: OpenPLCStore, pouName: string, pouType: string, json: string): string {
  let pou: PLCPou
  try {
    pou = parseGraphicalPouFromString(json, 'ld', pouType)
  } catch {
    return json
  }
  return serializeGraphicalPouWithBody(
    pou,
    ladderBodyText(store, pouName, pou.interface?.variables ?? [], pou.body.value),
  )
}

const at = (error: LadderTextError, bodyLine: number): string =>
  `line ${error.at.line + bodyLine - 1}, column ${error.at.column}: ${error.reason}`

/** A diagram body written as text, and the live body it replaces. */
export interface WrittenBody {
  text: string
  /** The 1-based line of the file the body text starts on. */
  line: number
  /** The variables the text is read against. */
  variables: readonly PLCVariable[]
  live: unknown
  liveVariables: readonly PLCVariable[]
}

/**
 * The Ladder body for the agent's rung text, against the live body. A rung whose text is unchanged keeps its diagram
 * as it is; a changed or new rung is rebuilt and laid out; a read-only rung can only be kept or deleted.
 */
export function ladderBodyFromText(
  store: OpenPLCStore,
  pouName: string,
  written: WrittenBody,
): { ok: true; body: object } | { ok: false; reason: string } {
  let parsed: RungText[]
  try {
    parsed = parseRungs(written.text)
  } catch (error) {
    if (error instanceof LadderTextError) return { ok: false, reason: at(error, written.line) }
    throw error
  }
  if (parsed.length > MAX_LADDER_RUNGS) return { ok: false, reason: `more than ${MAX_LADDER_RUNGS} rungs` }

  const liveContext = lazy(() => contextFor(store, pouName, written.liveVariables))
  const context = lazy(() => contextFor(store, pouName, written.variables))
  const liveRungs = new Map(ladderRungsOf(written.live).map((rung) => [rung.id, rung]))
  const seen = new Set<string>()
  const rungs: RungLadderState[] = []
  for (const rung of parsed) {
    const line = rung.at.line + written.line - 1
    if (seen.has(rung.id)) return { ok: false, reason: `line ${line}: rung ${rung.id} appears twice` }
    seen.add(rung.id)
    const existing = liveRungs.get(rung.id)
    const unchanged = existing !== undefined && textOf(existing, liveContext()) === printRung(rung)
    if (existing !== undefined && unchanged) {
      rungs.push(existing)
      continue
    }
    if (rung.kind === 'readonly') {
      return {
        ok: false,
        reason: existing
          ? `line ${line}: rung ${rung.id} is read-only: keep it as it is or delete it`
          : `line ${line}: a new rung cannot be READONLY`,
      }
    }
    const built = buildWrittenRung(rung, context(), existing)
    if (!built.ok) return { ok: false, reason: at(built.error, written.line) }
    rungs.push(built.rung)
  }
  const liveBody: unknown = written.live
  return {
    ok: true,
    body: typeof liveBody === 'object' && liveBody !== null ? { ...liveBody, rungs } : { name: pouName, rungs },
  }
}

/**
 * The project file for the agent's Ladder text, against the live file `liveJson`. A rung whose text is unchanged
 * keeps its diagram as it is; a changed or new rung is rebuilt and laid out; a read-only rung can only be kept or
 * deleted.
 */
export function ladderFileFromText(
  store: OpenPLCStore,
  pouName: string,
  pouType: string,
  text: string,
  liveJson: string,
): LadderFileResult {
  if (text.length > MAX_LADDER_TEXT_BYTES) {
    return { ok: false, reason: `the file is larger than ${MAX_LADDER_TEXT_BYTES} characters` }
  }
  let sections
  let live: PLCPou
  try {
    sections = readGraphicalPouSections(text, pouType)
    live = parseGraphicalPouFromString(liveJson, 'ld', pouType)
  } catch (error) {
    return { ok: false, reason: errorText(error) }
  }
  if (sections.name !== pouName) {
    return {
      ok: false,
      reason: `the file declares ${sections.name}, not ${pouName}; rename a POU with 'openplc pou rename'`,
    }
  }
  const converted = ladderBodyFromText(store, pouName, {
    text: sections.body,
    line: sections.bodyLine,
    variables: sections.variables,
    live: live.body.value,
    liveVariables: live.interface?.variables ?? [],
  })
  if (!converted.ok) return converted
  const body = converted.body
  const pou: PLCPou & { variablesText?: string } = {
    ...live,
    documentation: sections.documentation,
    variablesText: sections.variablesText,
    interface: { ...live.interface, variables: sections.variables, returnType: sections.returnType },
  }
  return {
    ok: true,
    content: serializeGraphicalPouWithBody(pou, JSON.stringify(body, null, 2)),
    variablesText: sections.variablesText,
  }
}
