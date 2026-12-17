import type { Edge, Node } from '@xyflow/react'

import { emitFbdBody } from '../../../backend/shared/transpilers/st-transpiler/walker/fbd'
import type { FBDRungState, PLCPou, PLCVariable } from '../../../middleware/shared/ports/types'
import type { OpenPLCStore } from '../../store'
import { buildFbdFromText, type FbdTextContext, fbdToText } from '../../store/slices/fbd/utils/fbd-text'
import { FbdTextError, parseFbd, printFbd } from '../../utils/fbd-text/syntax'
import { parseGraphicalPouFromString, readGraphicalPouSections } from '../../utils/PLC/pou-text-parser'
import { serializeGraphicalPouWithBody } from '../../utils/PLC/pou-text-serializer'
import { createBlockSignatureResolver } from '../../utils/PLC/xml-parser/block-signatures'

/** An FBD file the agent writes is refused above this size or element count. */
export const MAX_FBD_TEXT_BYTES = 1_000_000
export const MAX_FBD_ELEMENTS = 5_000

export type FbdFileResult = { ok: true; content: string; variablesText: string } | { ok: false; reason: string }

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
function stOf(rung: FBDRungState): string {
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

const textCache = new WeakMap<object, string>()

function bodyText(rung: FBDRungState, key: object, context: FbdTextContext): string {
  const cached = textCache.get(key)
  if (cached !== undefined) return cached
  const text = printFbd(fbdToText(rung, context, () => stOf(rung)))
  textCache.set(key, text)
  return text
}

/** The FBD POU file as the agent sees it: declarations as written, then one line per element. */
export function fbdFileText(store: OpenPLCStore, pouType: string, json: string): string {
  let pou: PLCPou
  try {
    pou = parseGraphicalPouFromString(json, 'fbd', pouType)
  } catch {
    return json
  }
  const body: unknown = pou.body.value
  const key = typeof body === 'object' && body !== null ? body : pou
  return serializeGraphicalPouWithBody(
    pou,
    bodyText(fbdRungOf(body), key, contextFor(store, pou.interface?.variables ?? [])),
  )
}

/**
 * The project file for the agent's FBD text, against the live file `liveJson`. Unchanged text keeps the diagram as it
 * is; otherwise elements keep their place by id and new ones are laid out. A read-only body can only be kept.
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
  const at = (error: FbdTextError): string =>
    `line ${error.at.line + sections.bodyLine - 1}, column ${error.at.column}: ${error.reason}`

  const liveBody: unknown = live.body.value
  const liveRung = fbdRungOf(liveBody)
  const liveText = bodyText(
    liveRung,
    typeof liveBody === 'object' && liveBody !== null ? liveBody : live,
    contextFor(store, live.interface?.variables ?? []),
  )
  let rung = liveRung
  if (sections.body.trim() !== liveText.trim()) {
    let parsed
    try {
      parsed = parseFbd(sections.body)
    } catch (error) {
      if (error instanceof FbdTextError) return { ok: false, reason: at(error) }
      throw error
    }
    if (parsed.kind === 'readonly') {
      return { ok: false, reason: 'this FBD body is read-only: keep its text as it is' }
    }
    if (parsed.elements.length > MAX_FBD_ELEMENTS)
      return { ok: false, reason: `more than ${MAX_FBD_ELEMENTS} elements` }
    const built = buildFbdFromText(parsed, contextFor(store, sections.variables), liveRung)
    if (!built.ok) return { ok: false, reason: at(built.error) }
    rung = built.rung
  }

  const body = typeof liveBody === 'object' && liveBody !== null ? { ...liveBody, rung } : { name: pouName, rung }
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
