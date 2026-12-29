import type {
  OpcUaFieldConfig,
  OpcUaNodeConfig,
  OpcUaPermission,
  OpcUaPermissions,
  PLCServer,
} from '../../../../middleware/shared/ports/types'
import { projectLibraryNames } from '../../../../middleware/shared/utils/library/project-libraries'
import type { OpenPLCStore } from '../../../store'
import { findInstanceName } from '../../../utils/debug-variable-finder'
import { newUuid } from '../../../utils/new-uuid'
import { planBulkAdd } from '../../../utils/opcua/bulk-selection'
import { buildDefaultNodeConfig, firstValidationFailure, MAX_NODE_ID_LENGTH } from '../../../utils/opcua/node-defaults'
import { isGlobalScopePou } from '../../../utils/opcua/resolve-indices'
import { indexTree, treeIdForNode } from '../../../utils/opcua/tree-index'
import type { VariableTreeNode } from '../../../utils/opcua/types'
import { buildProjectVariableTree } from '../../../utils/opcua/variable-tree'
import type { ApplyResult } from '../apply-code-text'
import type { ParsedArgs } from './args'
import { buildWith, built, type BuiltCommand, fromResponse, refuse, usage } from './command-kit'
import { ArgumentError, parseAssignments, parseChoice } from './values'

const PERMISSIONS: readonly OpcUaPermission[] = ['r', 'w', 'rw']
const ROLES = ['viewer', 'operator', 'engineer'] as const
const TEXT_KEYS = ['nodeId', 'browseName', 'displayName', 'description'] as const
const NODE_KEYS = [...TEXT_KEYS, ...ROLES] as const
const MAX_DISPLAY_NAME_LENGTH = 128
const MAX_NAMESPACE_LENGTH = 256

export const OPCUA_HELP = [
  'openplc server node list <server> [--available]',
  `openplc server node add <server> <program|GVL>:<variable path> [--nodeId <id>] [--browseName <name>] [--displayName <name>] [--description <text>] [--viewer ${PERMISSIONS.join('|')}] [--operator ...] [--engineer ...]`,
  'openplc server node add <server> <program|GVL>:* (every variable of the program or of the globals; * alone for all)',
  `openplc server node set <server> <nodeId> key=value ... (${NODE_KEYS.join(', ')})`,
  'openplc server node remove <server> <nodeId>',
  'openplc server namespace <server> <uri>',
]

const help = (): string => OPCUA_HELP.join('\n  ')

type NodeFields = Partial<Record<(typeof TEXT_KEYS)[number], string>> & Partial<OpcUaPermissions>

const opcuaServer = (store: OpenPLCStore, name: string): PLCServer | undefined =>
  store.getState().project.data.servers?.find((server) => server.name === name && server.protocol === 'opcua')

const nodesOf = (server: PLCServer): OpcUaNodeConfig[] => server.opcuaServerConfig?.addressSpace.nodes ?? []

const noServer = (name: string): ApplyResult => refuse(`no OPC UA server named '${name}'`)

function variableTree(store: OpenPLCStore): VariableTreeNode[] {
  const state = store.getState()
  return buildProjectVariableTree(
    state.project.data,
    state.libraries.system,
    projectLibraryNames(state.bundledLibraryNames, state.enabledLibraries),
  )
}

const instancesOf = (store: OpenPLCStore) => store.getState().project.data.configurations.resource.instances

const reference = (node: { pouName: string; variablePath: string }): string => `${node.pouName}:${node.variablePath}`

const withPermissions = (fields: OpcUaFieldConfig[] | undefined, permissions: OpcUaPermissions) =>
  fields?.map(
    (field): OpcUaFieldConfig => ({
      ...field,
      permissions: { ...permissions },
      ...(field.fields ? { fields: withPermissions(field.fields, permissions) } : {}),
    }),
  )

function fieldsFrom(entries: Iterable<[string, string | undefined]>): NodeFields {
  const fields: NodeFields = {}
  for (const [key, value] of entries) {
    if (value === undefined) continue
    if (key === 'nodeId' || key === 'browseName' || key === 'displayName' || key === 'description') {
      fields[key] = value.trim()
    } else if (key === 'viewer' || key === 'operator' || key === 'engineer') {
      fields[key] = parseChoice(key, value, PERMISSIONS)
    } else {
      throw new ArgumentError(`unknown option '${key}'`)
    }
  }
  return fields
}

function applyFields(node: OpcUaNodeConfig, fields: NodeFields): OpcUaNodeConfig {
  const permissions: OpcUaPermissions = {
    viewer: fields.viewer ?? node.permissions.viewer,
    operator: fields.operator ?? node.permissions.operator,
    engineer: fields.engineer ?? node.permissions.engineer,
  }
  const changesPermissions = ROLES.some((role) => fields[role] !== undefined)
  return {
    ...node,
    nodeId: fields.nodeId ?? node.nodeId,
    browseName: fields.browseName ?? node.browseName,
    displayName: fields.displayName ?? node.displayName,
    description: fields.description ?? node.description,
    permissions,
    ...(changesPermissions && node.fields ? { fields: withPermissions(node.fields, permissions) } : {}),
  }
}

const FAILURES: Record<NonNullable<ReturnType<typeof firstValidationFailure>>, string> = {
  'node-id-too-long': `the node id is longer than ${MAX_NODE_ID_LENGTH} characters`,
  'node-id-exists': 'another node already has that node id',
  'browse-name-too-long': 'the browse name is longer than 64 characters',
}

/** Why `node` cannot be stored beside `others`, by the rules of the editor's node dialog. */
function nodeProblem(node: OpcUaNodeConfig, others: readonly OpcUaNodeConfig[]): string | undefined {
  if (node.nodeId === '') return 'the node id is empty'
  if (node.browseName === '') return 'the browse name is empty'
  if (node.displayName === '') return 'the display name is empty'
  if (node.displayName.length > MAX_DISPLAY_NAME_LENGTH) {
    return `the display name is longer than ${MAX_DISPLAY_NAME_LENGTH} characters`
  }
  const failure = firstValidationFailure(node, new Set(others.map((other) => other.nodeId.trim().toLowerCase())))
  return failure ? FAILURES[failure] : undefined
}

const findNode = (server: PLCServer, nodeId: string): OpcUaNodeConfig | undefined =>
  nodesOf(server).find((node) => node.nodeId.trim().toLowerCase() === nodeId.trim().toLowerCase())

function selectable(nodes: readonly VariableTreeNode[], into: VariableTreeNode[] = []): VariableTreeNode[] {
  for (const node of nodes) {
    if (node.isSelectable) into.push(node)
    if (node.children) selectable(node.children, into)
  }
  return into
}

/** Answers `openplc server node list`; undefined for anything that changes the project. */
export function describeOpcUa(store: OpenPLCStore, verb: string, args: ParsedArgs): string | undefined {
  const [sub, name] = args.positional
  if (verb !== 'node' || sub !== 'list' || !name) return undefined
  const server = opcuaServer(store, name)
  if (!server) return `no OPC UA server named '${name}'\n`
  const nodes = nodesOf(server)
  const lines = [
    `Namespace: ${server.opcuaServerConfig?.addressSpace.namespaceUri ?? ''}`,
    'Nodes (node id, variable, type, viewer/operator/engineer):',
  ]
  if (nodes.length === 0) lines.push('  none')
  for (const node of nodes) {
    const { viewer, operator, engineer } = node.permissions
    lines.push(`  ${node.nodeId}  ${reference(node)}  ${node.variableType}  ${viewer}/${operator}/${engineer}`)
  }
  if (args.flags.available !== undefined) {
    const tree = variableTree(store)
    const index = indexTree(tree)
    const exposed = new Set(nodes.map((node) => treeIdForNode(node, index)))
    lines.push('Variables that can be added (<program|GVL>:<path>, type):')
    const free = selectable(tree).filter((entry) => !exposed.has(entry.id))
    if (free.length === 0) lines.push('  none')
    for (const entry of free) lines.push(`  ${reference(entry)}  ${entry.variableType ?? entry.type}`)
  }
  lines.push('')
  return lines.join('\n')
}

function addOne(store: OpenPLCStore, name: string, target: string, fields: NodeFields, id: string): ApplyResult {
  const server = opcuaServer(store, name)
  if (!server) return noServer(name)
  const separator = target.indexOf(':')
  const pouName = target.slice(0, separator)
  const variablePath = target.slice(separator + 1)
  const tree = variableTree(store)
  const index = indexTree(tree)
  const entry = index.get(treeIdForNode({ pouName, variablePath }, index))
  if (!entry?.isSelectable) {
    return refuse(`no variable '${target}' can be exposed; see openplc server node list ${name} --available`)
  }
  if (!isGlobalScopePou(entry.pouName) && findInstanceName(entry.pouName, instancesOf(store)) === null) {
    return refuse(`program ${entry.pouName} has no instance; add one with openplc instance add`)
  }
  const nodes = nodesOf(server)
  const exposed = new Set(nodes.map((node) => treeIdForNode(node, index)))
  if (exposed.has(entry.id)) return refuse(`'${target}' is already a node`)
  const memberExposed = (node: VariableTreeNode): boolean =>
    (node.children ?? []).some((child) => exposed.has(child.id) || memberExposed(child))
  if (memberExposed(entry)) return refuse(`a member of '${target}' is already a node; remove it first`)
  const node = applyFields(
    buildDefaultNodeConfig(entry, () => id),
    fields,
  )
  const problem = nodeProblem(node, nodes)
  if (problem) return refuse(problem)
  return fromResponse(store.getState().projectActions.addOpcUaNode(name, node), 'the node was not added')
}

function addMany(store: OpenPLCStore, name: string, group: string, ids: string[]): ApplyResult {
  const server = opcuaServer(store, name)
  if (!server) return noServer(name)
  const tree = variableTree(store)
  const groups = group === '' ? tree : tree.filter((entry) => entry.pouName === group)
  if (groups.length === 0) return refuse(`no program or global scope '${group}' has variables to expose`)
  let next = 0
  const plan = planBulkAdd({
    tree: groups,
    index: indexTree(tree),
    filter: '',
    existingNodes: nodesOf(server),
    instances: instancesOf(store),
    createId: () => (ids[next++] ??= newUuid()),
  })
  if (plan.nodes.length === 0) {
    const reasons = Object.entries(plan.skipped).map(([reason, count]) => `${count} ${reason}`)
    return refuse(`nothing to add${reasons.length > 0 ? ` (skipped: ${reasons.join(', ')})` : ''}`)
  }
  return fromResponse(store.getState().projectActions.addOpcUaNodes(name, plan.nodes), 'the nodes were not added')
}

function nodeCommand(args: ParsedArgs): BuiltCommand {
  const [sub, name, target, ...rest] = args.positional
  if (!sub || !name || !target) return usage(help())
  if (sub === 'add') {
    if (rest.length > 0) return usage(help())
    if (target === '*' || target.endsWith(':*')) {
      const group = target === '*' ? '' : target.slice(0, -2)
      const ids: string[] = []
      return built(`Expose ${group === '' ? 'every variable' : `the variables of ${group}`} on ${name}`, (store) =>
        addMany(store, name, group, ids),
      )
    }
    if (!target.includes(':')) return usage(help())
    const fields = fieldsFrom(Object.entries(args.flags))
    const id = newUuid()
    return built(`Expose ${target} on ${name}`, (store) => addOne(store, name, target, fields, id))
  }
  if (sub === 'set') {
    if (rest.length === 0) return usage(help())
    const fields = fieldsFrom(parseAssignments(rest, NODE_KEYS))
    return built(`Change node ${target} of ${name}`, (store) => {
      const server = opcuaServer(store, name)
      if (!server) return noServer(name)
      const node = findNode(server, target)
      if (!node) return refuse(`no node '${target}'; see openplc server node list ${name}`)
      const next = applyFields(node, fields)
      const problem = nodeProblem(
        next,
        nodesOf(server).filter((other) => other.id !== node.id),
      )
      if (problem) return refuse(problem)
      return fromResponse(
        store.getState().projectActions.updateOpcUaNode(name, node.id, next),
        'the node was not changed',
      )
    })
  }
  if (sub === 'remove') {
    if (rest.length > 0) return usage(help())
    return built(`Remove node ${target} from ${name}`, (store) => {
      const server = opcuaServer(store, name)
      if (!server) return noServer(name)
      const node = findNode(server, target)
      if (!node) return refuse(`no node '${target}'; see openplc server node list ${name}`)
      return fromResponse(store.getState().projectActions.removeOpcUaNode(name, node.id), 'the node was not removed')
    })
  }
  return usage(help())
}

/** Builds the OPC UA address space commands; undefined when the command is another server command. */
export function buildOpcUaCommand(noun: string, verb: string, args: ParsedArgs): BuiltCommand | undefined {
  if (noun !== 'server') return undefined
  if (verb === 'node') return buildWith(help(), () => nodeCommand(args))
  if (verb !== 'namespace') return undefined
  const [name, uri] = args.positional
  if (!name || !uri || args.positional.length !== 2) return usage(help())
  if (uri.length > MAX_NAMESPACE_LENGTH || /\s/.test(uri)) {
    return usage(`the namespace is a URI without spaces, at most ${MAX_NAMESPACE_LENGTH} characters\n  ${help()}`)
  }
  return built(`Set the namespace of ${name} to ${uri}`, (store) => {
    if (!opcuaServer(store, name)) return noServer(name)
    return fromResponse(
      store.getState().projectActions.updateOpcUaAddressSpaceNamespace(name, uri),
      'the namespace was not changed',
    )
  })
}
