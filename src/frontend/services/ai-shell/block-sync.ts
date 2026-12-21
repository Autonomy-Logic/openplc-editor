import type { Node } from '@xyflow/react'

import type { PLCPou, RungLadderState } from '../../../middleware/shared/ports/types'
import { pouLabelSource } from '../../../middleware/shared/utils/ladder-layout/labels'
import type { OpenPLCStore } from '../../store'
import { fbdBlockInstance, updateFbdBlockToDefinition } from '../../store/slices/fbd/utils/update-block'
import { ladderBlockInstance, updateLadderBlockToDefinition } from '../../store/slices/ladder/utils/update-block'
import {
  blockDefinitionOf,
  blockDivergesFromDefinition,
  placedBlockVariant,
} from '../../utils/graphical/block-definition'
import { parseGraphicalPouFromString } from '../../utils/PLC/pou-text-parser'
import { applyPouText, listProjectFiles } from '../save-actions'
import { fbdFileWithRung, fbdRungOf } from './fbd-file'
import { ladderFileWithRungs, ladderRungsOf } from './ladder-file'

const PIN_CLASSES: ReadonlySet<string> = new Set(['input', 'output', 'inOut'])

/** The pins the blocks of the function or function block `name` draw, as one string; undefined for any other POU. */
function blockPinsOf(store: OpenPLCStore, name: string): string | undefined {
  const pou = store.getState().project.data.pous.find((candidate) => candidate.name === name)
  if (!pou || (pou.pouType !== 'function' && pou.pouType !== 'function-block')) return undefined
  const pins = (pou.interface?.variables ?? [])
    .filter((variable) => PIN_CLASSES.has(variable.class ?? ''))
    .map((variable) => `${variable.name}|${variable.class}|${variable.type.definition}|${variable.type.value}`)
  return JSON.stringify([pins, pou.pouType === 'function' ? (pou.interface?.returnType ?? '') : ''])
}

const GRAPHICAL_PATH = /^pous\/[^/]+\/([^/]+)\.(ld|fbd)$/

/** What the update of one block did, for the note the agent reads. */
interface BlockChange {
  /** The block's instance name with a leading space, or nothing for a function. */
  instance: string
  droppedPins: string[]
  readsRewired: number
  readsDropped: number
  refused?: string
}

interface DiagramUpdate {
  content?: string
  changes: BlockChange[]
}

const instanceOf = (node: Node): string => {
  const variable: unknown = node.data.variable
  const name =
    typeof variable === 'object' && variable !== null && 'name' in variable && typeof variable.name === 'string'
      ? variable.name
      : ''
  return name === '' ? '' : ` ${name}`
}

/** One line telling the agent what happened to the blocks of `type` in the diagram at `path`. */
function describe(path: string, type: string, changes: readonly BlockChange[]): string {
  const updated = changes.filter((change) => change.refused === undefined).length
  const parts = [`${path} changed: ${updated} block(s) of ${type} updated to its new pins`]
  for (const { instance, droppedPins, readsRewired, readsDropped, refused } of changes) {
    if (refused !== undefined) parts.push(`${type}${instance} not updated: ${refused}`)
    for (const pin of droppedPins) {
      parts.push(`the wire on pin ${pin} of ${type}${instance} was removed: ${type} has no pin ${pin} now`)
    }
    if (readsRewired > 0) {
      parts.push(`${readsRewired} read(s) of an in-out pin of ${type}${instance} now read what feeds the pin`)
    }
    if (readsDropped > 0) {
      parts.push(`${readsDropped} read(s) of an in-out pin of ${type}${instance} removed: nothing fed the pin`)
    }
  }
  return parts.join('; ')
}

/** The blocks of `type` in `nodes` that the editor marks for an update. */
function outdatedBlocks(store: OpenPLCStore, type: string, nodes: readonly Node[]): Node[] {
  const { project, libraries } = store.getState()
  return nodes.filter((node) => {
    const variant = node.type === 'block' ? placedBlockVariant(node.data) : undefined
    return (
      variant !== undefined &&
      blockDefinitionOf(variant, libraries.user, project.data.pous)?.name === type &&
      blockDivergesFromDefinition(node, libraries.user, project.data.pous)
    )
  })
}

function updateFbd(store: OpenPLCStore, pou: PLCPou, json: string, type: string): DiagramUpdate {
  const { project, libraries } = store.getState()
  const pous = project.data.pous
  let rung = fbdRungOf(parseGraphicalPouFromString(json, 'fbd', pou.pouType).body.value)
  const changes: BlockChange[] = []
  for (const node of outdatedBlocks(store, type, rung.nodes)) {
    const instance = instanceOf(node)
    const variable = fbdBlockInstance(pou.name, pous, rung, node.id)
    const update = updateFbdBlockToDefinition(
      rung,
      node.id,
      { pous, userLibraries: libraries.user },
      { id: node.id, variable, keepNumericIdAndOrder: true },
    )
    if (!update) continue
    if (!update.ok) {
      const refused = `in-out pin(s) ${update.ambiguousInOutPins.join(', ')} have more than one wire`
      changes.push({ instance, droppedPins: [], readsRewired: 0, readsDropped: 0, refused })
      continue
    }
    rung = { ...rung, nodes: update.nodes, edges: update.edges }
    const { rewired, dropped } = update.reads
    changes.push({ instance, droppedPins: update.droppedPins, readsRewired: rewired, readsDropped: dropped })
  }
  const updated = changes.some((change) => change.refused === undefined)
  return { ...(updated ? { content: fbdFileWithRung(pou.name, pou.pouType, json, rung) } : {}), changes }
}

function updateLadder(store: OpenPLCStore, pou: PLCPou, json: string, type: string): DiagramUpdate {
  const { project, libraries } = store.getState()
  const pous = project.data.pous
  const labelSource = pouLabelSource(project.data, pou.name)
  const changes: BlockChange[] = []
  const rungs = ladderRungsOf(parseGraphicalPouFromString(json, 'ld', pou.pouType).body.value).map((original) => {
    let rung: RungLadderState = original
    for (const node of outdatedBlocks(store, type, rung.nodes)) {
      const variable = ladderBlockInstance(pou.name, pous, rung, node.id)
      const update = updateLadderBlockToDefinition(
        rung,
        node.id,
        { pous, userLibraries: libraries.user, labelSource },
        { id: node.id, variable, keepNumericIdAndOrder: true },
      )
      if (!update) continue
      const { nodes, edges, handleBranches } = update
      rung = { ...rung, nodes, edges, ...(handleBranches ? { handleBranches } : {}) }
      changes.push({ instance: instanceOf(node), droppedPins: update.droppedPins, readsRewired: 0, readsDropped: 0 })
    }
    return rung
  })
  return {
    ...(changes.length > 0 ? { content: ladderFileWithRungs(pou.name, pou.pouType, json, rungs) } : {}),
    changes,
  }
}

/**
 * Updates every block of the function or function block `type` that no longer matches its pins, in every Ladder and
 * FBD POU of `store`, with the editors' own "update block", and loads each changed diagram as an agent write is
 * loaded. Returns one note per changed diagram.
 */
function updateBlocksOf(store: OpenPLCStore, type: string): string[] {
  const notes: string[] = []
  for (const spec of listProjectFiles(store)) {
    const match = GRAPHICAL_PATH.exec(spec.path)
    const pou = match ? store.getState().project.data.pous.find((candidate) => candidate.name === match[1]) : undefined
    if (!match || !pou || pou.name === type || pou.body.language !== match[2]) continue
    let update: DiagramUpdate
    try {
      update =
        match[2] === 'fbd' ? updateFbd(store, pou, spec.content, type) : updateLadder(store, pou, spec.content, type)
    } catch (error) {
      notes.push(`${spec.path}: the blocks of ${type} could not be updated: ${String(error)}`)
      continue
    }
    if (update.changes.length === 0) continue
    if (update.content !== undefined && !applyPouText(store, pou.name, update.content).success) {
      notes.push(`${spec.path}: the blocks of ${type} could not be updated`)
      continue
    }
    notes.push(describe(spec.path, type, update.changes))
  }
  return notes
}

/**
 * Runs `apply`, a change to the POU `name`, and when it changed the pins of a function or function block, updates
 * the blocks of it in the Ladder and FBD diagrams as the editor's "update block" does. The notes say what changed.
 */
export function applyUpdatingBlocks<R extends { ok: boolean }>(
  store: OpenPLCStore,
  name: string,
  apply: () => R,
): { result: R; notes: string[] } {
  const before = blockPinsOf(store, name)
  const result = apply()
  if (!result.ok || before === undefined || blockPinsOf(store, name) === before) return { result, notes: [] }
  return { result, notes: updateBlocksOf(store, name) }
}
