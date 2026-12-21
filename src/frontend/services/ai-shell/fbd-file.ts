import type { Edge, Node } from '@xyflow/react'

import { emitFbdBody } from '../../../backend/shared/transpilers/st-transpiler/walker/fbd'
import type { FBDRungState, PLCPou, PLCVariable } from '../../../middleware/shared/ports/types'
import type { OpenPLCStore } from '../../store'
import { snappedNodes } from '../../store/slices/fbd/utils/fbd-layout'
import { buildFbdFromText, type FbdTextContext, fbdToText } from '../../store/slices/fbd/utils/fbd-text'
import { FbdTextError, parseFbd, printFbd } from '../../utils/fbd-text/syntax'
import { parseGraphicalPouFromString, readGraphicalPouSections } from '../../utils/PLC/pou-text-parser'
import { serializeGraphicalPouWithBody } from '../../utils/PLC/pou-text-serializer'
import { createBlockSignatureResolver } from '../../utils/PLC/xml-parser/block-signatures'
import type { WrittenBody } from './ladder-file'

/** An FBD file the agent writes is refused above this size or element count. */
export const MAX_FBD_TEXT_BYTES = 1_000_000
export const MAX_FBD_ELEMENTS = 5_000

/** `notes` tells what the layout could not do as the text asked. */
export type FbdFileResult =
  | { ok: true; content: string; variablesText: string; notes: string[] }
  | { ok: false; reason: string }

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const isNodeList = (value: unknown): value is Node[] =>
  Array.isArray(value) &&
  value.every((node) => typeof node === 'object' && node !== null && 'id' in node && 'data' in node)
const isEdgeList = (value: unknown): value is Edge[] =>
  Array.isArray(value) &&
  value.every((edge) => typeof edge === 'object' && edge !== null && 'source' in edge && 'target' in edge)

/** The diagram of a stored FBD body, or an empty one. */
export function fbdRungOf(value: unknown): FBDRungState {
  const rung: unknown = typeof value === 'object' && value !== null && 'rung' in value ? value.rung : undefined
  if (typeof rung !== 'object' || rung === null) return { comment: '', nodes: [], edges: [], selectedNodes: [] }
  const nodes: unknown = 'nodes' in rung ? rung.nodes : []
  const edges: unknown = 'edges' in rung ? rung.edges : []
  const comment: unknown = 'comment' in rung ? rung.comment : ''
  return {
    comment: typeof comment === 'string' ? comment : '',
    nodes: isNodeList(nodes) ? nodes : [],
    edges: isEdgeList(edges) ? edges : [],
    selectedNodes: [],
  }
}

function contextFor(store: OpenPLCStore, variables: readonly PLCVariable[]): FbdTextContext {
  const state = store.getState()
  return {
    variables: [...variables, ...state.project.data.configurations.resource.globalVariables],
    resolveBlock: createBlockSignatureResolver(state.project.data.pous, state.libraries.system, undefined),
  }
}

/** The ST the compiler would emit for the body: shown for a diagram the text form cannot express. */
export function fbdBodySt(rung: FBDRungState): string {
  try {
    return emitFbdBody({
      rung: {
        id: 'fbd',
        comment: rung.comment,
        nodes: rung.nodes.map((node) => ({
          id: node.id,
          type: node.type ?? '',
          position: node.position,
          data: node.data,
        })),
        edges: rung.edges.map(({ id, source, target, sourceHandle, targetHandle }) => ({
          id,
          source,
          target,
          sourceHandle,
          targetHandle,
        })),
      },
    }).bodySt.trim()
  } catch (error) {
    return `(no Structured Text: ${errorText(error)})`
  }
}

const bodyText = (rung: FBDRungState, context: FbdTextContext): string =>
  printFbd(fbdToText(rung, context, () => fbdBodySt(rung)))

/** The diagram with every element on the grid; the same object when all of them already are. */
function onGrid(rung: FBDRungState): FBDRungState {
  const nodes = snappedNodes(rung.nodes)
  return nodes.every((node, index) => node === rung.nodes[index]) ? rung : { ...rung, nodes }
}

/** The POU file `liveJson` with `rung` as its diagram and everything else as it is. */
export function fbdFileWithRung(pouName: string, pouType: string, liveJson: string, rung: FBDRungState): string {
  const live = parseGraphicalPouFromString(liveJson, 'fbd', pouType)
  const liveBody: unknown = live.body.value
  const body = typeof liveBody === 'object' && liveBody !== null ? { ...liveBody, rung } : { name: pouName, rung }
  return serializeGraphicalPouWithBody(live, JSON.stringify(body, null, 2))
}

/** The FBD body `value` as text, one line per element, read against `variables`. */
export function fbdBodyText(store: OpenPLCStore, variables: readonly PLCVariable[], value: unknown): string {
  return bodyText(fbdRungOf(value), contextFor(store, variables))
}

/** The FBD POU file as the agent sees it: declarations as written, then one line per element. */
export function fbdFileText(store: OpenPLCStore, pouType: string, json: string): string {
  let pou: PLCPou
  try {
    pou = parseGraphicalPouFromString(json, 'fbd', pouType)
  } catch {
    return json
  }
  return serializeGraphicalPouWithBody(pou, fbdBodyText(store, pou.interface?.variables ?? [], pou.body.value))
}

/**
 * The FBD body for the agent's text, against the live body. Unchanged text keeps the diagram and only puts its
 * elements on the grid; otherwise each element goes where the text says and the ones with no position are laid out.
 * A read-only body can only be kept. `notes` tells what the layout could not do as the text asked.
 */
export function fbdBodyFromText(
  store: OpenPLCStore,
  pouName: string,
  written: WrittenBody,
): { ok: true; body: object; notes: string[] } | { ok: false; reason: string } {
  const at = (error: FbdTextError): string =>
    `line ${error.at.line + written.line - 1}, column ${error.at.column}: ${error.reason}`
  const liveBody: unknown = written.live
  const liveRung = fbdRungOf(liveBody)
  const liveForm = fbdToText(liveRung, contextFor(store, written.liveVariables), () => fbdBodySt(liveRung))
  const liveText = printFbd(liveForm)
  let rung = liveForm.kind === 'diagram' ? onGrid(liveRung) : liveRung
  let notes: string[] = []
  if (written.text.trim() !== liveText.trim()) {
    let parsed
    try {
      parsed = parseFbd(written.text)
    } catch (error) {
      if (error instanceof FbdTextError) return { ok: false, reason: at(error) }
      throw error
    }
    if (parsed.kind === 'readonly') {
      return { ok: false, reason: 'this FBD body is read-only: keep its text as it is' }
    }
    if (parsed.elements.length > MAX_FBD_ELEMENTS)
      return { ok: false, reason: `more than ${MAX_FBD_ELEMENTS} elements` }
    const built = buildFbdFromText(parsed, contextFor(store, written.variables), liveRung)
    if (!built.ok) return { ok: false, reason: at(built.error) }
    rung = built.rung
    notes = built.notes.map((note) => note.replace('<pou>', pouName))
  }
  const body = typeof liveBody === 'object' && liveBody !== null ? { ...liveBody, rung } : { name: pouName, rung }
  return { ok: true, body, notes }
}

/**
 * The project file for the agent's FBD text, against the live file `liveJson`. Unchanged text keeps the diagram and
 * only puts its elements on the grid; otherwise each element goes where the text says and the ones with no position
 * are laid out. A read-only body can only be kept.
 */
export function fbdFileFromText(
  store: OpenPLCStore,
  pouName: string,
  pouType: string,
  text: string,
  liveJson: string,
): FbdFileResult {
  if (text.length > MAX_FBD_TEXT_BYTES)
    return { ok: false, reason: `the file is larger than ${MAX_FBD_TEXT_BYTES} characters` }
  let sections
  let live: PLCPou
  try {
    sections = readGraphicalPouSections(text, pouType)
    live = parseGraphicalPouFromString(liveJson, 'fbd', pouType)
  } catch (error) {
    return { ok: false, reason: errorText(error) }
  }
  if (sections.name !== pouName) {
    return {
      ok: false,
      reason: `the file declares ${sections.name}, not ${pouName}; rename a POU with 'openplc pou rename'`,
    }
  }
  const converted = fbdBodyFromText(store, pouName, {
    text: sections.body,
    line: sections.bodyLine,
    variables: sections.variables,
    live: live.body.value,
    liveVariables: live.interface?.variables ?? [],
  })
  if (!converted.ok) return converted
  const { body, notes } = converted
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
    notes,
  }
}
