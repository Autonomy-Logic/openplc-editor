import type { DebugEnumMember, DebugTreeNode } from '../../middleware/shared/ports/types'
import { GLOBAL_CONFIG_NAME } from './debug-variable-finder'

export const GLOBAL_SCOPE_LABEL = 'Global'

export type MonitorRow = {
  compositeKey: string
  fullPath: string
  /** Short member name, as the declaration spells it. */
  name: string
  /** What the Variable cell shows: the qualified tag on a root row, the member name below it. */
  label: string
  scope: string
  type: string
  depth: number
  isComplex: boolean
  hasChildren: boolean
  isRoot: boolean
  /** Entry of the table this row descends from, so a member's row knows which tag to drop. */
  rootKey: string
  /** The tag is in the table but not in the current tree: removed from the project, or not resolved yet. */
  isUnresolved: boolean
  debugIndex?: number
  enumValues?: DebugEnumMember[]
}

export type MonitorScope = {
  scope: string
  nodes: DebugTreeNode[]
}

export function monitorScopeOf(compositeKey: string): string {
  const owner = compositeKey.split(':')[0]
  return owner === GLOBAL_CONFIG_NAME ? GLOBAL_SCOPE_LABEL : owner
}

/** Compiler-generated output of a function call, addressable by the diagram but never a tag the user declared. */
const isCompilerTemporary = (node: DebugTreeNode): boolean => node.name.toUpperCase().startsWith('_TMP_')

/**
 * Roots of the flat debug tree map, which holds every node, nested ones included.
 * A member only ever reaches a table by expanding its parent, never as a tag of its own.
 */
export function rootMonitorNodes(treeMap: ReadonlyMap<string, DebugTreeNode>): DebugTreeNode[] {
  const childKeys = new Set<string>()
  for (const node of treeMap.values()) {
    for (const child of node.children ?? []) childKeys.add(child.compositeKey)
  }
  return Array.from(treeMap.values()).filter((node) => !childKeys.has(node.compositeKey) && !isCompilerTemporary(node))
}

/** The project's tags grouped by the scope that declares them, each scope's tags sorted by name. */
export function buildMonitorScopes(treeMap: ReadonlyMap<string, DebugTreeNode>): MonitorScope[] {
  const scopes = new Map<string, DebugTreeNode[]>()

  for (const node of rootMonitorNodes(treeMap)) {
    const scope = monitorScopeOf(node.compositeKey)
    const nodes = scopes.get(scope)
    if (nodes) nodes.push(node)
    else scopes.set(scope, [node])
  }

  return Array.from(scopes.entries())
    .map(([scope, nodes]) => ({ scope, nodes: [...nodes].sort((a, b) => a.name.localeCompare(b.name)) }))
    .sort((a, b) => {
      if (a.scope === GLOBAL_SCOPE_LABEL) return -1
      if (b.scope === GLOBAL_SCOPE_LABEL) return 1
      return a.scope.localeCompare(b.scope)
    })
}

function nodeMatches(node: DebugTreeNode, needle: string): boolean {
  if (node.name.toLowerCase().includes(needle) || node.type.toLowerCase().includes(needle)) return true
  return (node.children ?? []).some((child) => nodeMatches(child, needle))
}

export function filterMonitorScopes(scopes: MonitorScope[], query: string): MonitorScope[] {
  const needle = query.trim().toLowerCase()
  if (needle.length === 0) return scopes

  return scopes
    .map((scope) => ({
      scope: scope.scope,
      nodes: scope.scope.toLowerCase().includes(needle)
        ? scope.nodes
        : scope.nodes.filter((node) => nodeMatches(node, needle)),
    }))
    .filter((scope) => scope.nodes.length > 0)
}

/** Qualified tag the way the user names it: the scope, then the path from its root variable. */
export function monitorRowLabel(node: DebugTreeNode): string {
  const separator = node.compositeKey.indexOf(':')
  if (separator < 0) return node.name
  return `${monitorScopeOf(node.compositeKey)}.${node.compositeKey.slice(separator + 1)}`
}

/** Keeps a tag the tree cannot resolve visible, instead of letting the table silently lose a row. */
function unresolvedRow(entry: string): MonitorRow {
  const separator = entry.indexOf(':')
  const name = separator < 0 ? entry : entry.slice(separator + 1)
  return {
    compositeKey: entry,
    fullPath: entry,
    name,
    label: separator < 0 ? entry : `${monitorScopeOf(entry)}.${name}`,
    scope: monitorScopeOf(entry),
    type: '',
    depth: 0,
    isComplex: false,
    hasChildren: false,
    isRoot: true,
    rootKey: entry,
    isUnresolved: true,
  }
}

export type BuildMonitorRowsInput = {
  tree: ReadonlyMap<string, DebugTreeNode>
  entries: string[]
  expandedKeys?: ReadonlySet<string>
}

/**
 * Rows of one table: each entry as a root row, and the members of an expanded root below it,
 * the way the debugger's variables panel reads.
 */
export function buildMonitorRows({ tree, entries, expandedKeys }: BuildMonitorRowsInput): MonitorRow[] {
  const expanded = expandedKeys ?? new Set<string>()
  const rows: MonitorRow[] = []

  const pushNode = (node: DebugTreeNode, depth: number, rootKey: string) => {
    const hasChildren = (node.children?.length ?? 0) > 0
    rows.push({
      compositeKey: node.compositeKey,
      fullPath: node.fullPath,
      name: node.name,
      label: depth === 0 ? monitorRowLabel(node) : node.name,
      scope: monitorScopeOf(node.compositeKey),
      type: node.type,
      depth,
      isComplex: node.isComplex,
      hasChildren,
      isRoot: depth === 0,
      rootKey,
      isUnresolved: false,
      ...(node.debugIndex !== undefined ? { debugIndex: node.debugIndex } : {}),
      ...(node.enumValues ? { enumValues: node.enumValues } : {}),
    })

    if (!hasChildren || !expanded.has(node.compositeKey)) return
    for (const child of node.children ?? []) pushNode(child, depth + 1, rootKey)
  }

  for (const entry of entries) {
    const node = tree.get(entry)
    if (node) pushNode(node, 0, entry)
    else rows.push(unresolvedRow(entry))
  }

  return rows
}
