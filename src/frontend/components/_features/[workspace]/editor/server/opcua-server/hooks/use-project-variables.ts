import { useProjectLibraryNames } from '@root/frontend/hooks/use-project-libraries'
import { useOpenPLCStore } from '@root/frontend/store'
import type { VariableTreeNode } from '@root/frontend/utils/opcua/types'
import { buildProjectVariableTree } from '@root/frontend/utils/opcua/variable-tree'
import { useMemo } from 'react'

/**
 * Hook to extract variables from the project for OPC-UA address space configuration.
 * Returns a hierarchical tree structure of all selectable variables.
 * Base types, structures, FBs, and arrays are all selectable.
 * Complex types (structures, FBs, arrays) are expanded to their leaf variables during index resolution.
 */
export const useProjectVariables = (): VariableTreeNode[] => {
  const {
    project: { data: projectData },
    libraries,
  } = useOpenPLCStore()
  const libraryNames = useProjectLibraryNames()

  return useMemo(
    () => buildProjectVariableTree(projectData, libraries.system, libraryNames),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the tree reads only these parts of the project
    [
      projectData.pous,
      projectData.dataTypes,
      projectData.configurations.resource.globalVariables,
      libraries.system,
      libraryNames,
    ],
  )
}

// Helper exports for tree manipulation

export const findTreeNodeById = (nodes: VariableTreeNode[], id: string): VariableTreeNode | undefined => {
  for (const node of nodes) {
    if (node.id === id) return node
    if (node.children) {
      const found = findTreeNodeById(node.children, id)
      if (found) return found
    }
  }
  return undefined
}

export const getAllSelectableIds = (nodes: VariableTreeNode[]): string[] => {
  const ids: string[] = []
  const traverse = (node: VariableTreeNode) => {
    if (node.isSelectable) ids.push(node.id)
    node.children?.forEach(traverse)
  }
  nodes.forEach(traverse)
  return ids
}

export const isNodeOrChildrenSelected = (node: VariableTreeNode, selectedIds: Set<string>): boolean => {
  if (selectedIds.has(node.id)) return true
  return node.children?.some((child) => isNodeOrChildrenSelected(child, selectedIds)) ?? false
}

export const getAllChildIds = (node: VariableTreeNode): string[] => {
  const ids: string[] = []
  const traverse = (n: VariableTreeNode) => {
    if (n.isSelectable) ids.push(n.id)
    n.children?.forEach(traverse)
  }
  traverse(node)
  return ids
}

export const getSelectableDescendantIds = (node: VariableTreeNode): string[] => {
  const ids: string[] = []
  const traverse = (n: VariableTreeNode, isRoot: boolean) => {
    if (!isRoot && n.isSelectable) ids.push(n.id)
    n.children?.forEach((child) => traverse(child, false))
  }
  traverse(node, true)
  return ids
}

export const areAllChildrenSelected = (node: VariableTreeNode, selectedIds: Set<string>): boolean => {
  const descendantIds = getSelectableDescendantIds(node)
  if (descendantIds.length === 0) return false
  return descendantIds.every((id) => selectedIds.has(id))
}

export const areAnyChildrenSelected = (node: VariableTreeNode, selectedIds: Set<string>): boolean => {
  const descendantIds = getSelectableDescendantIds(node)
  return descendantIds.some((id) => selectedIds.has(id))
}

export type SelectionState = 'none' | 'some' | 'all'

export const getSelectionState = (node: VariableTreeNode, selectedIds: Set<string>): SelectionState => {
  if (selectedIds.has(node.id)) return 'all'

  if (node.children && node.children.length > 0) {
    const descendantIds = getSelectableDescendantIds(node)
    if (descendantIds.length === 0) return 'none'

    const selectedCount = descendantIds.filter((id) => selectedIds.has(id)).length
    if (selectedCount === 0) return 'none'
    if (selectedCount === descendantIds.length) return 'all'
    return 'some'
  }

  return 'none'
}
