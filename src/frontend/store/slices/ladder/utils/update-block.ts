import type { HandleBranch, PLCPou, PLCVariable, RungLadderState } from '../../../../../middleware/shared/ports/types'
import { relayoutRung } from '../../../../../middleware/shared/utils/ladder-layout'
import { pouLabelSource } from '../../../../../middleware/shared/utils/ladder-layout/labels'
import { buildBlockNode } from '../../../../components/_atoms/graphical-editor/ladder/buildNodes'
import { getLadderPouVariablesRungNodeAndEdges } from '../../../../components/_atoms/graphical-editor/ladder/utils/utils'
import { reconcileBranchesIfNeeded } from '../../../../components/_molecules/graphical-editor/ladder/rung/ladder-utils/elements/handle-branch'
import {
  blockDefinitionOf,
  blockDivergesFromDefinition,
  definitionPins,
  functionOutPin,
  placedBlockVariant,
} from '../../../../utils/graphical/block-definition'
import { type BlockUpdateContext, drawnInstance } from '../../fbd/utils/update-block'

export type LadderBlockUpdate = {
  nodes: RungLadderState['nodes']
  edges: RungLadderState['edges']
  /** The rung's handle branches after the update; undefined when the block had none. */
  handleBranches: HandleBranch[] | undefined
  /** Pins of the old block whose variable or branch the rebuilt block has no pin for; both are dropped. */
  droppedPins: string[]
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/** A variable bound to a Ladder block's pin, as its node stores it, with the fields read here. */
type ConnectedVariable = { stored: Record<string, unknown>; handleId: string; handleTableId?: string; bound: boolean }

/** The variables bound to a Ladder block's pins. */
function connectedVariablesOf(data: Record<string, unknown>): ConnectedVariable[] {
  const stored: unknown = data.connectedVariables
  if (!Array.isArray(stored)) return []
  const items: unknown[] = stored
  const connected: ConnectedVariable[] = []
  for (const item of items) {
    if (!isRecord(item) || typeof item.handleId !== 'string') continue
    const variable = item.variable
    connected.push({
      stored: item,
      handleId: item.handleId,
      ...(typeof item.handleTableId === 'string' ? { handleTableId: item.handleTableId } : {}),
      bound: isRecord(variable) && typeof variable.name === 'string' && variable.name !== '',
    })
  }
  return connected
}

/** The global position of a node's first handle, which a rebuilt Ladder block is anchored on. */
function firstHandlePosition(data: Record<string, unknown>): { x: number; y: number } | undefined {
  const handles: unknown = data.handles
  const first: unknown = Array.isArray(handles) ? handles[0] : undefined
  const position = isRecord(first) ? first.glbPosition : undefined
  if (!isRecord(position) || typeof position.x !== 'number' || typeof position.y !== 'number') return undefined
  return { x: position.x, y: position.y }
}

/**
 * "Update block", for the editor's badge and the agent alike: rebuilds the block `nodeId` of `rung` from the project
 * POU its variant names, keeping its node id, numeric id and execution order, binds the instance variable of the POU
 * `pouName` (else the drawn name), keeps the variables on pins that still exist (by name, then variable id),
 * reconciles the branches on its pins and lays the rung out again. Undefined when there is nothing to update.
 */
export function updateLadderBlockToDefinition(
  rung: RungLadderState,
  nodeId: string,
  { pouName, project, userLibraries }: BlockUpdateContext,
): LadderBlockUpdate | undefined {
  const node = rung.nodes.find((candidate) => candidate.id === nodeId)
  const blockVariant = node ? placedBlockVariant(node.data) : undefined
  const anchor = node ? firstHandlePosition(node.data) : undefined
  if (!node || !blockVariant || !anchor || !blockDivergesFromDefinition(node, userLibraries, project.pous)) {
    return undefined
  }
  const libPou = blockDefinitionOf(blockVariant, userLibraries, project.pous)
  if (!libPou) return undefined

  const newNodeVariables = definitionPins(libPou)
  if (libPou.pouType === 'function') newNodeVariables.push(functionOutPin(libPou))

  const executionControl = node.data.executionControl
  const built = buildBlockNode({
    id: node.id,
    posX: node.position.x,
    posY: node.position.y,
    handleX: anchor.x,
    handleY: anchor.y,
    variant: {
      name: libPou.name,
      documentation: libPou.documentation,
      type: blockVariant.type,
      variables: [...newNodeVariables],
    },
    executionControl: typeof executionControl === 'boolean' ? executionControl : undefined,
  })

  const droppedPins: string[] = []
  const connectedVariables = connectedVariablesOf(node.data)
    .map((connected) => {
      if (newNodeVariables.some((newVar) => newVar.name === connected.handleId)) return connected.stored
      if (connected.handleTableId) {
        const matchId = newNodeVariables.find((newVar) => newVar.id === connected.handleTableId)
        if (matchId) return { ...connected.stored, handleId: matchId.name }
      }
      if (connected.bound) droppedPins.push(connected.handleId)
      return undefined
    })
    .filter((v): v is NonNullable<typeof v> => v !== undefined)

  const newBlockNode = {
    ...built,
    data: {
      ...built.data,
      connectedVariables,
      variable: ladderBlockInstance(pouName, project.pous, rung, node.id),
      numericId: node.data.numericId,
      executionOrder: node.data.executionOrder,
    },
  }

  let newNodes = rung.nodes.map((n) => (n.id === node.id ? newBlockNode : n))
  let newEdges = [...rung.edges]

  // Branches are reconciled before the edges are moved, so branch edges get the new block id.
  const reconciled = reconcileBranchesIfNeeded(
    { ...rung, nodes: newNodes, edges: newEdges },
    node.id,
    newBlockNode.id,
    newBlockNode.data.variant.variables,
  )
  if (reconciled) {
    newNodes = reconciled.nodes
    newEdges = reconciled.edges
    const keptBranches = new Set(reconciled.handleBranches.map((branch) => `${branch.direction}:${branch.handleId}`))
    for (const branch of rung.handleBranches ?? []) {
      if (branch.blockId === node.id && !keptBranches.has(`${branch.direction}:${branch.handleId}`)) {
        droppedPins.push(branch.handleId)
      }
    }
  }
  const handleBranches = reconciled?.handleBranches

  // Every edge of the rung chain moves to the rebuilt block's primary pins.
  for (const edge of rung.edges.filter((e) => e.source === node.id)) {
    const newEdge = {
      ...edge,
      id: edge.id.replace(node.id, newBlockNode.id),
      source: newBlockNode.id,
      sourceHandle: newBlockNode.data.outputConnector.id,
    }
    newEdges = newEdges.map((e) => (e.id === edge.id ? newEdge : e))
  }
  for (const edge of rung.edges.filter((e) => e.target === node.id)) {
    const newEdge = {
      ...edge,
      id: edge.id.replace(node.id, newBlockNode.id),
      target: newBlockNode.id,
      targetHandle: newBlockNode.data.inputConnector.id,
    }
    newEdges = newEdges.map((e) => (e.id === edge.id ? newEdge : e))
  }

  const { nodes, edges } = relayoutRung(
    { ...rung, nodes: newNodes, edges: newEdges, ...(handleBranches && { handleBranches }) },
    pouLabelSource(project, pouName),
  )
  return { nodes, edges, handleBranches, droppedPins: [...new Set(droppedPins)] }
}

/** The instance variable of the block `nodeId` in the POU `pouName`; the drawn name when it finds none. */
function ladderBlockInstance(
  pouName: string,
  pous: PLCPou[],
  rung: RungLadderState,
  nodeId: string,
): PLCVariable | { id?: string; name: string } {
  const flows = [{ name: pouName, updated: false, rungs: [rung] }]
  const { node, variables } = getLadderPouVariablesRungNodeAndEdges(pouName, pous, flows, { nodeId })
  return variables.selected ?? (node ? drawnInstance(node.data) : { name: '' })
}
