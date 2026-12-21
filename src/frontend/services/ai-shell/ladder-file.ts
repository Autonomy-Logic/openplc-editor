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

/** The POU file `liveJson` with `rungs` as its diagram and everything else as it is. */
export function ladderFileWithRungs(
  pouName: string,
  pouType: string,
  liveJson: string,
  rungs: readonly RungLadderState[],
): string {
  const live = parseGraphicalPouFromString(liveJson, 'ld', pouType)
  const liveBody: unknown = live.body.value
  const body = typeof liveBody === 'object' && liveBody !== null ? { ...liveBody, rungs } : { name: pouName, rungs }
  return serializeGraphicalPouWithBody(live, JSON.stringify(body, null, 2))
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

/** The Ladder POU file as the agent sees it: declarations as written, then one text block per rung. */
export function ladderFileText(store: OpenPLCStore, pouName: string, pouType: string, json: string): string {
  let pou: PLCPou
  try {
    pou = parseGraphicalPouFromString(json, 'ld', pouType)
  } catch {
    return json
  }
  const context = lazy(() => contextFor(store, pouName, pou.interface?.variables ?? []))
  const body = ladderRungsOf(pou.body.value)
    .map((rung) => textOf(rung, context()))
    .join('\n')
  return serializeGraphicalPouWithBody(pou, body)
}

const at = (error: LadderTextError, bodyLine: number): string =>
  `line ${error.at.line + bodyLine - 1}, column ${error.at.column}: ${error.reason}`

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
  let parsed: RungText[]
  try {
    parsed = parseRungs(sections.body)
  } catch (error) {
    if (error instanceof LadderTextError) return { ok: false, reason: at(error, sections.bodyLine) }
    throw error
  }
  if (parsed.length > MAX_LADDER_RUNGS) return { ok: false, reason: `more than ${MAX_LADDER_RUNGS} rungs` }

  const liveContext = lazy(() => contextFor(store, pouName, live.interface?.variables ?? []))
  const context = lazy(() => contextFor(store, pouName, sections.variables))
  const liveRungs = new Map(ladderRungsOf(live.body.value).map((rung) => [rung.id, rung]))
  const seen = new Set<string>()
  const rungs: RungLadderState[] = []
  for (const rung of parsed) {
    const line = rung.at.line + sections.bodyLine - 1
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
    if (!built.ok) return { ok: false, reason: at(built.error, sections.bodyLine) }
    rungs.push(built.rung)
  }

  const liveBody: unknown = live.body.value
  const body = typeof liveBody === 'object' && liveBody !== null ? { ...liveBody, rungs } : { name: pouName, rungs }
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
