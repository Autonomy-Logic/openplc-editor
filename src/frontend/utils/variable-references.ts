import type { Node } from '@xyflow/react'

import type { PLCPou, PLCVariable } from '../../middleware/shared/ports/types'
import {
  countVariableReferences,
  isSfcChart,
  renameVariableReferences,
} from '../../middleware/shared/utils/sfc-layout/model'
import { replaceInStCode, stCodeMatches } from '../../middleware/shared/utils/st-text/scan'

type LadderRung = { id: string; nodes: Node[] }
type LadderFlow = { name: string; rungs: LadderRung[] }
type FBDFlow = { name: string; rung: { nodes: Node[] } }

export type VariableReferenceLocation = {
  pouName: string
  editorType: 'ladder' | 'fbd' | 'st' | 'il' | 'python' | 'cpp' | 'sfc'
  nodeId?: string
  rungId?: string
  elementType?: 'contact' | 'coil' | 'block-instance' | 'block-connection' | 'variable'
  connectionIndex?: number
  lineNumber?: number
  columnStart?: number
  columnEnd?: number
}

export type ReferenceImpactAnalysis = {
  totalReferences: number
  byPou: Map<string, number>
  byEditorType: Map<string, number>
  references: VariableReferenceLocation[]
}

/** The POU that declares `name`'s variables and the blocks that use them: an SFC block resolves to its chart. */
export function variableScope(
  sfcBlocks: ReadonlyArray<{ name: string; pou: string }>,
  name: string,
): { pou: string; sharing: string[] } {
  const owner = sfcBlocks.find((block) => block.name.toUpperCase() === name.toUpperCase())?.pou ?? name
  const sharing = sfcBlocks
    .filter((block) => block.pou.toUpperCase() === owner.toUpperCase())
    .map((block) => block.name)
  return { pou: owner, sharing }
}

export function findAllReferencesToVariable(
  variableName: string,
  _variableType: PLCVariable['type'],
  pouName: string,
  pous: PLCPou[],
  ladderFlows: LadderFlow[],
  fbdFlows: FBDFlow[],
  scope?: 'local' | 'global',
  /** POUs that use `pouName`'s variables as their own: the blocks of an SFC chart. */
  sharing: string[] = [],
  /** The SFC blocks of the project: in a global search, a chart's blocks use its external declarations. */
  sfcBlocks: ReadonlyArray<{ name: string; pou: string }> = [],
): ReferenceImpactAnalysis {
  const normalizedName = variableName.toLowerCase()
  const references: VariableReferenceLocation[] = []

  const isGlobalScope = scope === 'global'

  if (!isGlobalScope) {
    const pou = pous.find((p) => p.name === pouName)
    if (!pou) {
      return {
        totalReferences: 0,
        byPou: new Map(),
        byEditorType: new Map(),
        references: [],
      }
    }

    searchWithinPou(pou, pouName, normalizedName, variableName, ladderFlows, fbdFlows, references)
    for (const name of sharing) {
      const block = pous.find((candidate) => candidate.name === name)
      if (block) searchWithinPou(block, name, normalizedName, variableName, ladderFlows, fbdFlows, references)
    }
  } else {
    pous.forEach((pou) => {
      const hasExternalVar = (pou.interface?.variables ?? []).some(
        (v) => v.class === 'external' && v.name.toLowerCase() === normalizedName,
      )

      if (!hasExternalVar) return
      searchWithinPou(pou, pou.name, normalizedName, variableName, ladderFlows, fbdFlows, references)
      for (const block of sfcBlocks.filter((candidate) => candidate.pou === pou.name)) {
        const blockPou = pous.find((candidate) => candidate.name === block.name)
        if (blockPou)
          searchWithinPou(blockPou, block.name, normalizedName, variableName, ladderFlows, fbdFlows, references)
      }
    })
  }

  const byPou = new Map<string, number>()
  const byEditorType = new Map<string, number>()

  references.forEach((ref) => {
    byPou.set(ref.pouName, (byPou.get(ref.pouName) || 0) + 1)
    byEditorType.set(ref.editorType, (byEditorType.get(ref.editorType) || 0) + 1)
  })

  return {
    totalReferences: references.length,
    byPou,
    byEditorType,
    references,
  }
}

function searchWithinPou(
  pou: PLCPou,
  pouName: string,
  normalizedName: string,
  variableName: string,
  ladderFlows: LadderFlow[],
  fbdFlows: FBDFlow[],
  references: VariableReferenceLocation[],
): void {
  const ladderFlow = ladderFlows.find((f) => f.name === pouName)
  if (ladderFlow) {
    ladderFlow.rungs.forEach((rung) => {
      rung.nodes.forEach((node) => {
        if (node.type === 'contact' || node.type === 'coil') {
          const data = node.data as { variable?: PLCVariable | { name?: string } }
          if (data.variable?.name?.toLowerCase() === normalizedName) {
            references.push({
              pouName,
              editorType: 'ladder',
              nodeId: node.id,
              rungId: rung.id,
              elementType: node.type,
            })
          }
        }

        if (node.type === 'block') {
          const data = node.data as {
            variable?: PLCVariable | { name?: string }
            connectedVariables?: Array<{
              handleId: string
              variable?: PLCVariable
            }>
          }

          if (data.variable?.name?.toLowerCase() === normalizedName) {
            references.push({
              pouName,
              editorType: 'ladder',
              nodeId: node.id,
              rungId: rung.id,
              elementType: 'block-instance',
            })
          }

          data.connectedVariables?.forEach((conn, index) => {
            if (conn.variable?.name?.toLowerCase() === normalizedName) {
              references.push({
                pouName,
                editorType: 'ladder',
                nodeId: node.id,
                rungId: rung.id,
                elementType: 'block-connection',
                connectionIndex: index,
              })
            }
          })
        }

        if (node.type === 'variable') {
          const data = node.data as { variable?: PLCVariable | { name?: string } }
          if (data.variable?.name?.toLowerCase() === normalizedName) {
            references.push({
              pouName,
              editorType: 'ladder',
              nodeId: node.id,
              rungId: rung.id,
              elementType: 'variable',
            })
          }
        }
      })
    })
  }

  const fbdFlow = fbdFlows.find((f) => f.name === pouName)
  if (fbdFlow) {
    fbdFlow.rung.nodes.forEach((node) => {
      if (node.type === 'contact' || node.type === 'coil') {
        const data = node.data as { variable?: PLCVariable | { name?: string } }
        if (data.variable?.name?.toLowerCase() === normalizedName) {
          references.push({
            pouName,
            editorType: 'fbd',
            nodeId: node.id,
            elementType: node.type,
          })
        }
      }

      if (node.type === 'block') {
        const data = node.data as {
          variable?: PLCVariable | { name?: string }
          connectedVariables?: Array<{
            handleId: string
            variable?: PLCVariable
          }>
        }

        if (data.variable?.name?.toLowerCase() === normalizedName) {
          references.push({
            pouName,
            editorType: 'fbd',
            nodeId: node.id,
            elementType: 'block-instance',
          })
        }

        data.connectedVariables?.forEach((conn, index) => {
          if (conn.variable?.name?.toLowerCase() === normalizedName) {
            references.push({
              pouName,
              editorType: 'fbd',
              nodeId: node.id,
              elementType: 'block-connection',
              connectionIndex: index,
            })
          }
        })
      }

      if (
        node.type === 'variable' ||
        node.type === 'input-variable' ||
        node.type === 'output-variable' ||
        node.type === 'inout-variable'
      ) {
        const data = node.data as { variable?: PLCVariable | { name?: string } }
        if (data.variable?.name?.toLowerCase() === normalizedName) {
          references.push({
            pouName,
            editorType: 'fbd',
            nodeId: node.id,
            elementType: 'variable',
          })
        }
      }
    })
  }

  if (pou.body.language === 'sfc' && isSfcChart(pou.body.value)) {
    const count = countVariableReferences(pou.body.value, variableName)
    for (let index = 0; index < count; index++) references.push({ pouName, editorType: 'sfc' })
  }

  if (
    pou.body.language === 'st' ||
    pou.body.language === 'il' ||
    pou.body.language === 'python' ||
    pou.body.language === 'cpp'
  ) {
    const editorType = pou.body.language
    const bodyValue = typeof pou.body.value === 'string' ? pou.body.value : ''
    const variablePattern = new RegExp(`\\b${variableName}\\b`, 'gi')
    const matches =
      editorType === 'st' || editorType === 'il'
        ? stCodeMatches(bodyValue, variablePattern)
        : [...bodyValue.matchAll(variablePattern)]
    for (const match of matches) {
      const before = bodyValue.slice(0, match.index)
      const lineStart = before.lastIndexOf('\n') + 1
      references.push({
        pouName,
        editorType,
        lineNumber: before.split('\n').length,
        columnStart: match.index - lineStart,
        columnEnd: match.index - lineStart + variableName.length,
      })
    }
  }
}

export function propagateVariableTypeChange(
  variableName: string,
  newType: PLCVariable['type'],
  pous: PLCPou[],
  projectActions: {
    updateVariable: (params: {
      scope: 'local' | 'global'
      rowId: number
      associatedPou?: string
      data: Partial<PLCVariable>
    }) => void
  },
): void {
  pous.forEach((pou) => {
    ;(pou.interface?.variables ?? []).forEach((variable, varIndex) => {
      if (variable.class === 'external' && variable.name.toLowerCase() === variableName.toLowerCase()) {
        projectActions.updateVariable({
          scope: 'local',
          rowId: varIndex,
          associatedPou: pou.name,
          data: { type: newType },
        })
      }
    })
  })
}

export function propagateVariableRename(
  oldName: string,
  newName: string,
  references: VariableReferenceLocation[],
  ladderFlows: LadderFlow[],
  fbdFlows: FBDFlow[],
  pous: PLCPou[],
  ladderFlowActions: {
    updateNode: (params: { editorName: string; rungId: string; nodeId: string; node: Node }) => void
  },
  fbdFlowActions: {
    updateNode: (params: { editorName: string; nodeId: string; node: Node }) => void
  },
  projectActions: {
    updatePou: (params: { name: string; content: PLCPou['body'] }) => void
    updateVariable: (params: {
      scope: 'local' | 'global'
      rowId: number
      associatedPou?: string
      data: Partial<PLCVariable>
    }) => void
  },
  scope?: 'local' | 'global',
  /** Called with each POU whose body or diagram the rename changed, to mark it unsaved. */
  onChanged: (pouName: string) => void = () => undefined,
): void {
  if (scope === 'global') {
    pous.forEach((pou) => {
      ;(pou.interface?.variables ?? []).forEach((variable, varIndex) => {
        if (variable.class === 'external' && variable.name.toLowerCase() === oldName.toLowerCase()) {
          projectActions.updateVariable({
            scope: 'local',
            rowId: varIndex,
            associatedPou: pou.name,
            data: { name: newName },
          })
        }
      })
    })
  }

  const textBasedRefsByPou = new Map<string, VariableReferenceLocation[]>()
  const graphicalRefs: VariableReferenceLocation[] = []

  const chartNames = new Set(references.filter((ref) => ref.editorType === 'sfc').map((ref) => ref.pouName))
  chartNames.forEach((pouName) => {
    const pou = pous.find((p) => p.name === pouName)
    if (!pou || pou.body.language !== 'sfc' || !isSfcChart(pou.body.value)) return
    const chart = renameVariableReferences(pou.body.value, oldName, newName)
    if (chart === pou.body.value) return
    projectActions.updatePou({ name: pouName, content: { language: 'sfc', value: chart } })
    onChanged(pouName)
  })

  references.forEach((ref) => {
    if (ref.editorType === 'sfc') return
    if (ref.editorType === 'st' || ref.editorType === 'il' || ref.editorType === 'python' || ref.editorType === 'cpp') {
      const pouRefs = textBasedRefsByPou.get(ref.pouName) || []
      pouRefs.push(ref)
      textBasedRefsByPou.set(ref.pouName, pouRefs)
    } else {
      graphicalRefs.push(ref)
    }
  })

  textBasedRefsByPou.forEach((_refs, pouName) => {
    const pou = pous.find((p) => p.name === pouName)
    if (!pou) return

    const bodyValue = pou.body.value
    if (typeof bodyValue !== 'string') return

    const language = pou.body.language
    if (language !== 'st' && language !== 'il' && language !== 'python' && language !== 'cpp') return

    try {
      const variablePattern = new RegExp(`\\b${oldName}\\b`, 'g')
      const updatedBody =
        language === 'st' || language === 'il'
          ? replaceInStCode(bodyValue, variablePattern, newName)
          : bodyValue.replace(variablePattern, newName)

      projectActions.updatePou({
        name: pouName,
        content: {
          language,
          value: updatedBody,
        },
      })
      onChanged(pouName)
    } catch (error) {
      console.error('Error updating POU body:', error)
    }
  })

  graphicalRefs.forEach((ref) => {
    if (ref.editorType === 'ladder' && ref.nodeId && ref.rungId) {
      const flow = ladderFlows.find((f) => f.name === ref.pouName)
      if (!flow) return

      const rung = flow.rungs.find((r) => r.id === ref.rungId)
      if (!rung) return

      const node = rung.nodes.find((n) => n.id === ref.nodeId)
      if (!node) return

      if (ref.elementType === 'contact' || ref.elementType === 'coil' || ref.elementType === 'variable') {
        const data = node.data as { variable?: PLCVariable | { name?: string } }
        if (data.variable) {
          ladderFlowActions.updateNode({
            editorName: ref.pouName,
            rungId: ref.rungId,
            nodeId: ref.nodeId,
            node: {
              ...node,
              data: {
                ...node.data,
                variable: { ...data.variable, name: newName },
              },
            },
          })
          onChanged(ref.pouName)
        }
      } else if (ref.elementType === 'block-instance') {
        const data = node.data as { variable?: PLCVariable | { name?: string } }
        if (data.variable) {
          ladderFlowActions.updateNode({
            editorName: ref.pouName,
            rungId: ref.rungId,
            nodeId: ref.nodeId,
            node: {
              ...node,
              data: {
                ...node.data,
                variable: { ...data.variable, name: newName },
              },
            },
          })
          onChanged(ref.pouName)
        }
      } else if (ref.elementType === 'block-connection' && ref.connectionIndex !== undefined) {
        const data = node.data as {
          connectedVariables?: Array<{
            handleId: string
            variable?: PLCVariable
          }>
        }
        if (
          data.connectedVariables &&
          data.connectedVariables[ref.connectionIndex] &&
          data.connectedVariables[ref.connectionIndex].variable
        ) {
          const updatedConnectedVariables = [...data.connectedVariables]
          const currentVariable = updatedConnectedVariables[ref.connectionIndex].variable as PLCVariable
          updatedConnectedVariables[ref.connectionIndex] = {
            ...updatedConnectedVariables[ref.connectionIndex],
            variable: {
              ...currentVariable,
              name: newName,
            },
          }
          ladderFlowActions.updateNode({
            editorName: ref.pouName,
            rungId: ref.rungId,
            nodeId: ref.nodeId,
            node: {
              ...node,
              data: {
                ...node.data,
                connectedVariables: updatedConnectedVariables,
              },
            },
          })
          onChanged(ref.pouName)
        }
      }
    } else if (ref.editorType === 'fbd' && ref.nodeId) {
      const flow = fbdFlows.find((f) => f.name === ref.pouName)
      if (!flow) return

      const node = flow.rung.nodes.find((n) => n.id === ref.nodeId)
      if (!node) return

      if (ref.elementType === 'contact' || ref.elementType === 'coil' || ref.elementType === 'variable') {
        const data = node.data as { variable?: PLCVariable | { name?: string } }
        if (data.variable) {
          fbdFlowActions.updateNode({
            editorName: ref.pouName,
            nodeId: ref.nodeId,
            node: {
              ...node,
              data: {
                ...node.data,
                variable: { ...data.variable, name: newName },
              },
            },
          })
          onChanged(ref.pouName)
        }
      } else if (ref.elementType === 'block-instance') {
        const data = node.data as { variable?: PLCVariable | { name?: string } }
        if (data.variable) {
          fbdFlowActions.updateNode({
            editorName: ref.pouName,
            nodeId: ref.nodeId,
            node: {
              ...node,
              data: {
                ...node.data,
                variable: { ...data.variable, name: newName },
              },
            },
          })
          onChanged(ref.pouName)
        }
      } else if (ref.elementType === 'block-connection' && ref.connectionIndex !== undefined) {
        const data = node.data as {
          connectedVariables?: Array<{
            handleId: string
            variable?: PLCVariable
          }>
        }
        if (
          data.connectedVariables &&
          data.connectedVariables[ref.connectionIndex] &&
          data.connectedVariables[ref.connectionIndex].variable
        ) {
          const updatedConnectedVariables = [...data.connectedVariables]
          const currentVariable = updatedConnectedVariables[ref.connectionIndex].variable as PLCVariable
          updatedConnectedVariables[ref.connectionIndex] = {
            ...updatedConnectedVariables[ref.connectionIndex],
            variable: {
              ...currentVariable,
              name: newName,
            },
          }
          fbdFlowActions.updateNode({
            editorName: ref.pouName,
            nodeId: ref.nodeId,
            node: {
              ...node,
              data: {
                ...node.data,
                connectedVariables: updatedConnectedVariables,
              },
            },
          })
          onChanged(ref.pouName)
        }
      }
    }
  })
}

export function validateVariableReference(
  variableName: string,
  expectedType: PLCVariable['type'],
  variables: PLCVariable[],
): { isValid: boolean; variable?: PLCVariable; error?: string } {
  const normalizedName = variableName.toLowerCase()
  const variable = variables.find((v) => v.name.toLowerCase() === normalizedName)

  if (!variable) {
    return {
      isValid: false,
      error: `Variable '${variableName}' not found`,
    }
  }

  const typeMatches =
    variable.type.definition === expectedType.definition &&
    variable.type.value.toUpperCase() === expectedType.value.toUpperCase()

  if (!typeMatches) {
    return {
      isValid: false,
      variable,
      error: `Type mismatch: expected ${expectedType.value}, got ${variable.type.value}`,
    }
  }

  return {
    isValid: true,
    variable,
  }
}
