import type { DebugTreeNode } from '../../../middleware/shared/ports/types'
import {
  buildMonitorRows,
  buildMonitorScopes,
  filterMonitorScopes,
  monitorRowLabel,
  monitorScopeOf,
  rootMonitorNodes,
} from '../monitor-rows'

const leaf = (compositeKey: string, name: string, type: string, debugIndex?: number): DebugTreeNode => ({
  name,
  fullPath: compositeKey.replace(':', '.'),
  compositeKey,
  type,
  isComplex: false,
  ...(debugIndex !== undefined ? { debugIndex } : {}),
})

const struct = (compositeKey: string, name: string, type: string, children: DebugTreeNode[]): DebugTreeNode => ({
  name,
  fullPath: compositeKey.replace(':', '.'),
  compositeKey,
  type,
  isComplex: true,
  children,
})

const motor = struct('main:motor', 'motor', 'MOTOR_CTRL', [
  leaf('main:motor.run', 'run', 'BOOL', 2),
  leaf('main:motor.speed', 'speed', 'INT', 3),
])

function treeOf(nodes: DebugTreeNode[]): Map<string, DebugTreeNode> {
  const map = new Map<string, DebugTreeNode>()
  const add = (node: DebugTreeNode) => {
    map.set(node.compositeKey, node)
    for (const child of node.children ?? []) add(child)
  }
  nodes.forEach(add)
  return map
}

describe('monitor rows', () => {
  it('names the configuration scope Global and a POU by its own name', () => {
    expect(monitorScopeOf('Config0:level')).toBe('Global')
    expect(monitorScopeOf('main:motor')).toBe('main')
  })

  it('keeps a member out of the roots, so it only reaches a table through its parent', () => {
    const roots = rootMonitorNodes(treeOf([motor]))

    expect(roots.map((node) => node.compositeKey)).toEqual(['main:motor'])
  })

  it('leaves the compiler temporaries out of the tree', () => {
    const roots = rootMonitorNodes(treeOf([motor, leaf('main:_TMP_ADD1_OUT', '_TMP_ADD1_OUT', 'INT', 9)]))

    expect(roots.map((node) => node.compositeKey)).toEqual(['main:motor'])
  })

  it('shows a dropped struct as one row until it is expanded', () => {
    const tree = treeOf([motor])

    const collapsed = buildMonitorRows({ tree, entries: ['main:motor'] })
    expect(collapsed.map((row) => row.label)).toEqual(['main.motor'])
    expect(collapsed[0]).toMatchObject({ hasChildren: true, isRoot: true, depth: 0 })

    const expanded = buildMonitorRows({ tree, entries: ['main:motor'], expandedKeys: new Set(['main:motor']) })
    expect(expanded.map((row) => [row.label, row.depth])).toEqual([
      ['main.motor', 0],
      ['run', 1],
      ['speed', 1],
    ])
  })

  it('carries the entry each member descends from, so a member row drops the right tag', () => {
    const rows = buildMonitorRows({
      tree: treeOf([motor]),
      entries: ['main:motor'],
      expandedKeys: new Set(['main:motor']),
    })

    expect(rows.every((row) => row.rootKey === 'main:motor')).toBe(true)
  })

  it('keeps the order the tags were dropped in and marks one the tree cannot resolve', () => {
    const tree = treeOf([motor, leaf('main:level', 'level', 'INT', 4)])

    const rows = buildMonitorRows({ tree, entries: ['main:level', 'main:gone', 'main:motor'] })

    expect(rows.map((row) => row.compositeKey)).toEqual(['main:level', 'main:gone', 'main:motor'])
    expect(rows.map((row) => row.isUnresolved)).toEqual([false, true, false])
    expect(rows[1]).toMatchObject({ label: 'main.gone', type: '', isRoot: true, rootKey: 'main:gone' })
  })

  it('qualifies a member dropped on its own with the path from its root variable', () => {
    expect(monitorRowLabel(motor)).toBe('main.motor')
    expect(monitorRowLabel(leaf('main:motor.speed', 'speed', 'INT'))).toBe('main.motor.speed')
    expect(monitorRowLabel(leaf('Config0:level', 'level', 'INT'))).toBe('Global.level')
  })

  it('groups the tree by scope, Global first, each scope sorted by name', () => {
    const tree = treeOf([motor, leaf('main:alarm', 'alarm', 'BOOL', 5), leaf('Config0:level', 'level', 'INT', 6)])

    expect(buildMonitorScopes(tree).map((scope) => [scope.scope, scope.nodes.map((node) => node.name)])).toEqual([
      ['Global', ['level']],
      ['main', ['alarm', 'motor']],
    ])
  })

  it('keeps Global first however the scopes come in', () => {
    const globalFirst = treeOf([leaf('Config0:level', 'level', 'INT', 6), leaf('main:alarm', 'alarm', 'BOOL', 5)])
    const globalLast = treeOf([leaf('main:alarm', 'alarm', 'BOOL', 5), leaf('Config0:level', 'level', 'INT', 6)])

    expect(buildMonitorScopes(globalFirst).map((scope) => scope.scope)).toEqual(['Global', 'main'])
    expect(buildMonitorScopes(globalLast).map((scope) => scope.scope)).toEqual(['Global', 'main'])
  })

  it('keeps a struct whose member matches the filter', () => {
    const scopes = buildMonitorScopes(treeOf([motor, leaf('main:alarm', 'alarm', 'BOOL', 5)]))

    expect(filterMonitorScopes(scopes, 'speed').map((scope) => scope.nodes.map((node) => node.name))).toEqual([
      ['motor'],
    ])
    expect(filterMonitorScopes(scopes, 'nothing')).toEqual([])
  })
})
