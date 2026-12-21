import type { Edge, Node } from '@xyflow/react'

import type { UserLibrary } from '../../../../../middleware/shared/ports/library-types'
import type { FBDRungState, PLCPou, PLCProjectData, PLCVariable } from '../../../../../middleware/shared/ports/types'
import { buildBlockNode } from '../../../../components/_atoms/graphical-editor/fbd/buildNodes'
import { getFBDPouVariablesRungNodeAndEdges } from '../../../../components/_atoms/graphical-editor/fbd/utils/utils'
import {
  blockDefinitionOf,
  blockDivergesFromDefinition,
  definitionPins,
  functionOutPin,
  placedBlockVariant,
} from '../../../../utils/graphical/block-definition'
import {
  ambiguousInOutFeeds,
  blockInputVariables,
  blockOutputVariables,
  rewireInOutReads,
} from '../../../../utils/graphical/in-out-pin-rules'

/** The project a block update reads: the POUs, the user libraries that name them, and the POU holding the diagram. */
export interface BlockUpdateContext {
  pouName: string
  project: PLCProjectData
  userLibraries: readonly UserLibrary[]
}

export type FbdBlockUpdate =
  | {
      ok: true
      nodes: Node[]
      edges: Edge[]
      /** Wires that read an in-out pin: re-pointed at the pin's source, or dropped when nothing fed it. */
      reads: { rewired: number; dropped: number }
      /** Pins of the old block whose wire the rebuilt block has no pin for; the wire is dropped. */
      droppedPins: string[]
    }
  | { ok: false; ambiguousInOutPins: string[] }

/**
 * "Update block", for the editor's badge and the agent alike: rebuilds the block `nodeId` of `rung` from the project
 * POU its variant names, keeping its node id, numeric id, execution order and position, binds the instance variable of
 * the POU `pouName` (else the drawn name), and moves each wire to the pin of the same name, or the same variable id.
 * Undefined when the block names no project POU or already matches it; refused when an in-out pin has two feeds.
 */
export function updateFbdBlockToDefinition(
  rung: FBDRungState,
  nodeId: string,
  { pouName, project, userLibraries }: BlockUpdateContext,
): FbdBlockUpdate | undefined {
  const node = rung.nodes.find((candidate) => candidate.id === nodeId)
  const blockVariant = node ? placedBlockVariant(node.data) : undefined
  if (!node || !blockVariant || !blockDivergesFromDefinition(node, userLibraries, project.pous)) return undefined
  const libPou = blockDefinitionOf(blockVariant, userLibraries, project.pous)
  if (!libPou) return undefined

  const newNodeVariables = definitionPins(libPou)
  if (libPou.pouType === 'function' && !newNodeVariables.some((v) => v.name === 'OUT')) {
    newNodeVariables.push({ ...functionOutPin(libPou), id: 'OUT' })
  }

  const executionControl = node.data.executionControl
  const built = buildBlockNode({
    id: node.id,
    position: { x: node.position.x, y: node.position.y },
    variant: { name: libPou.name, type: blockVariant.type, variables: newNodeVariables },
    executionControl: typeof executionControl === 'boolean' ? executionControl : undefined,
  })
  const newNode = {
    ...built,
    data: {
      ...built.data,
      variable: fbdBlockInstance(pouName, project.pous, rung, node.id),
      numericId: node.data.numericId,
      executionOrder: node.data.executionOrder,
    },
  }

  const originalNodeInputs = blockInputVariables(blockVariant.variables)
  const originalNodeSources = blockOutputVariables(blockVariant.variables)
  const updatedInputVariables = blockInputVariables(newNode.data.variant.variables)
  const updatedOutputVariables = blockOutputVariables(newNode.data.variant.variables)

  const newNodes = rung.nodes.map((nodeItem) => (nodeItem.id === node.id ? newNode : nodeItem))

  // An in-out pin fed by more than one wire has no single source to re-point its readers at.
  const ambiguous = ambiguousInOutFeeds(node, rung.edges)
  if (ambiguous.length > 0) return { ok: false, ambiguousInOutPins: ambiguous }

  // Reads of in-out pins are re-pointed first: a rewired edge no longer starts on the block, so the remap keeps it.
  const reads = rewireInOutReads(node, rung.edges)

  const droppedPins: string[] = []
  const dropped = (pin: string | null | undefined): null => {
    droppedPins.push(pin ?? '')
    return null
  }
  const newEdges = reads.edges
    .map((edge) => {
      if (edge.source === node.id) {
        const original = originalNodeSources.find((v) => v.name === edge.sourceHandle)
        if (!original) return dropped(edge.sourceHandle)
        const updatedHandle =
          updatedOutputVariables.find((v) => v.name === original.name) ??
          (original.id ? updatedOutputVariables.find((v) => v.id === original.id) : undefined)
        return updatedHandle
          ? { ...edge, source: newNode.id, sourceHandle: updatedHandle.name }
          : dropped(original.name)
      }
      if (edge.target === node.id) {
        const original = originalNodeInputs.find((v) => v.name === edge.targetHandle)
        if (!original) return dropped(edge.targetHandle)
        const updatedHandle =
          updatedInputVariables.find((v) => v.name === original.name) ??
          (original.id ? updatedInputVariables.find((v) => v.id === original.id) : undefined)
        return updatedHandle
          ? { ...edge, target: newNode.id, targetHandle: updatedHandle.name }
          : dropped(original.name)
      }
      return edge
    })
    .filter((edge) => edge !== null)

  return {
    ok: true,
    nodes: newNodes,
    edges: newEdges,
    reads: { rewired: reads.rewired, dropped: reads.dropped },
    droppedPins,
  }
}

/** The name a block already shows, when it is not a variable of its POU (a global instance, say). */
export function drawnInstance(data: Record<string, unknown>): { id?: string; name: string } {
  const variable: unknown = data.variable
  if (typeof variable !== 'object' || variable === null || !('name' in variable)) return { name: '' }
  const name = typeof variable.name === 'string' ? variable.name : ''
  return 'id' in variable && typeof variable.id === 'string' ? { id: variable.id, name } : { name }
}

/** The instance variable of the block `nodeId` in the POU `pouName`; the drawn name when it finds none. */
function fbdBlockInstance(
  pouName: string,
  pous: PLCPou[],
  rung: FBDRungState,
  nodeId: string,
): PLCVariable | { id?: string; name: string } {
  const { node, variables } = getFBDPouVariablesRungNodeAndEdges(
    pouName,
    pous,
    [{ name: pouName, updated: false, rung }],
    {
      nodeId,
    },
  )
  return variables.selected ?? (node ? drawnInstance(node.data) : { name: '' })
}
