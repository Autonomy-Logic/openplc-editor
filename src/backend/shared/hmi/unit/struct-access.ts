/**
 * Structures and in-outs in screens and widget blocks, as source rewrites made before STruC++ compiles them.
 *
 * A PLC variable is reached one elementary value at a time, so an assignment of a whole structure, array or block
 * to or from a PLC variable is written out as one assignment per value below it. A widget's VAR_IN_OUT is compiled
 * as an input marked `hmi_inout`; a screen that binds a PLC variable to it reads the variable every frame and writes
 * back only the values the widget changed.
 */
import type { ASTNode, Statement, VariableExpression } from 'strucpp'

import type { HmiPlcVariable } from '../../../../middleware/shared/ports/hmi-preview-types'
import { maskStComments } from '../../../../middleware/shared/utils/hmi/references'
import { SourceText } from '../../../../middleware/shared/utils/hmi/st-source-text'
import { loadStrucpp } from '../../library/strucpp-runtime'
import type { HmiWidgetCatalog } from '../lib/widget-catalog'

/** The pragma that marks an input compiled from a VAR_IN_OUT. */
export const HMI_INOUT_ATTRIBUTE = 'hmi_inout'
/** Name of the file the project's data types compile from, in the project's widget library. */
export const HMI_TYPES_FILE = 'hmi_types'

const CONFIG_PREFIXES = ['CONFIG0.RES0.', 'CONFIG0.']
const TYPE_BLOCK = /^[ \t]*TYPE\b[\s\S]*?^[ \t]*END_TYPE\b[^\n]*\n?/gim
const BOUND_FLAG = 'HMI__Bound'

type AssignmentNode = Extract<Statement, { kind: 'AssignmentStatement' }>
const isAssignment = (node: ASTNode): node is AssignmentNode => node.kind === 'AssignmentStatement'
const isVariable = (node: ASTNode): node is VariableExpression => node.kind === 'VariableExpression'

/** A PLC path as the variable list names it, upper case, without spaces, configuration and resource. */
function pathKey(path: string): string {
  const upper = path.replace(/\s+/g, '').toUpperCase()
  const prefix = CONFIG_PREFIXES.find((p) => upper.startsWith(p))
  return prefix ? upper.slice(prefix.length) : upper
}

/** The TYPE blocks of the PLC declarations and what is left without them. */
export function splitPlcTypes(declarations: string): { types: string; rest: string } {
  const masked = maskStComments(declarations)
  const types: string[] = []
  let rest = ''
  let at = 0
  for (const match of masked.matchAll(TYPE_BLOCK)) {
    const start = match.index ?? 0
    const end = start + match[0].length
    types.push(declarations.slice(start, end))
    rest += declarations.slice(at, start)
    at = end
  }
  return { types: types.join('\n'), rest: rest + declarations.slice(at) }
}

/** `source` with every VAR_IN_OUT block written as inputs marked `hmi_inout`, on the same lines. */
export function inOutAsInputs(source: string): string {
  const parsed = loadStrucpp().parse(source)
  const blocks = (parsed.ast?.functionBlocks ?? []).flatMap((fb) =>
    fb.varBlocks.filter((b) => b.blockType === 'VAR_IN_OUT'),
  )
  if (blocks.length === 0) return source
  const text = new SourceText(source)
  const patches = blocks.flatMap((block) => {
    const start = text.start(block.sourceSpan)
    const keyword = /^VAR_IN_OUT/i.exec(source.slice(start))
    if (!keyword) return []
    return [
      { start, end: start + keyword[0].length, text: 'VAR_INPUT' },
      ...block.declarations.map((d) => {
        const at = text.start(d.sourceSpan)
        return { start: at, end: at, text: `{attribute '${HMI_INOUT_ATTRIBUTE}'} ` }
      }),
    ]
  })
  return applyPatches(source, patches)
}

interface Patch {
  start: number
  end: number
  text: string
}

function applyPatches(source: string, patches: readonly Patch[]): string {
  let out = source
  for (const p of [...patches].sort((a, b) => b.start - a.start))
    out = out.slice(0, p.start) + p.text + out.slice(p.end)
  return out
}

interface Leaf {
  /** What follows the structure's path: `.Field`, `[3].Field`; empty for the variable itself. */
  suffix: string
  variable: HmiPlcVariable
}

/** The elementary values below every path prefix of the variable list, and the elementary variables themselves. */
function leafIndex(variables: readonly HmiPlcVariable[]): {
  below: Map<string, Leaf[]>
  exact: Map<string, HmiPlcVariable>
} {
  const below = new Map<string, Leaf[]>()
  const exact = new Map<string, HmiPlcVariable>()
  for (const variable of variables) {
    if (variable.source || variable.struct) continue
    const path = variable.path.replace(/\s+/g, '')
    exact.set(pathKey(path), variable)
    for (const match of path.matchAll(/[.[]/g)) {
      const at = match.index ?? 0
      const key = pathKey(path.slice(0, at))
      const leaves = below.get(key) ?? []
      leaves.push({ suffix: path.slice(at), variable })
      below.set(key, leaves)
    }
  }
  return { below, exact }
}

const writable = (v: HmiPlcVariable): boolean => !v.constant && !v.blockOutput

/** The type a shadow of `variable` is declared with. */
const shadowType = (v: HmiPlcVariable): string => (/^W?STRING$/i.test(v.type.trim()) ? `${v.type.trim()}(254)` : v.type)

/**
 * `source`, a screen's block, with whole-structure assignments to and from PLC variables written per value, and PLC
 * variables bound to in-outs of its elements read every frame and written when the element changed them.
 */
export function expandStructAccess(
  source: string,
  variables: readonly HmiPlcVariable[],
  catalog: HmiWidgetCatalog,
): string {
  const strucpp = loadStrucpp()
  const fb = strucpp.parse(source).ast?.functionBlocks[0]
  if (!fb) return source
  const text = new SourceText(source)
  const { below, exact } = leafIndex(variables)
  const elementTypes = new Map<string, string>()
  for (const block of fb.varBlocks)
    for (const d of block.declarations) for (const n of d.names) elementTypes.set(n.toUpperCase(), d.type.name)
  const inOutOf = (target: string): boolean => {
    const parts = target.replace(/\s+/g, '').split('.')
    if (parts.length !== 2) return false
    const info = catalog.widgets.get((elementTypes.get(parts[0].toUpperCase()) ?? '').toUpperCase())
    return info?.properties.some((p) => p.inOut && p.name.toUpperCase() === parts[1].toUpperCase()) ?? false
  }
  const topLevel = new Set<ASTNode>(fb.body)
  const patches: Patch[] = []
  const shadows: string[] = []
  let bindings = 0
  const visit = (node: ASTNode): void => {
    if (!isAssignment(node) || !isVariable(node.target) || !isVariable(node.value)) return
    const target = text.slice(node.target.sourceSpan)
    const value = text.slice(node.value.sourceSpan)
    const targetKey = pathKey(target)
    const valueKey = pathKey(value)
    const start = text.start(node.sourceSpan)
    let end = text.end(node.sourceSpan)
    const rest = /^\s*;/.exec(source.slice(end))
    if (rest) end += rest[0].length
    const lines = '\n'.repeat(source.slice(start, end).split('\n').length - 1)
    const whole = exact.get(valueKey)
    const leaves: Leaf[] | undefined = below.get(valueKey) ?? (whole ? [{ suffix: '', variable: whole }] : undefined)
    if (leaves && topLevel.has(node) && inOutOf(target)) {
      const id = bindings++
      const statements = leaves.map((leaf, i) => {
        const t = `${target}${leaf.suffix}`
        const v = `${value}${leaf.suffix}`
        if (!writable(leaf.variable)) return `${t} := ${v};`
        const shadow = `HMI__io${id}_${i}`
        shadows.push(`${shadow} : ${shadowType(leaf.variable)};`)
        return `IF ${BOUND_FLAG} AND (${t} <> ${shadow}) THEN ${v} := ${t}; ELSE ${t} := ${v}; END_IF; ${shadow} := ${t};`
      })
      patches.push({ start, end, text: `${statements.join(' ')}${lines}` })
      return
    }
    const read = below.get(valueKey)
    const written = below.get(targetKey)
    if (!read && !written) return
    const statements = (written ?? read ?? [])
      .filter((leaf) => !written || writable(leaf.variable))
      .map((leaf) => `${target}${leaf.suffix} := ${value}${leaf.suffix};`)
    patches.push({ start, end, text: `${statements.join(' ')}${lines}` })
  }
  for (const root of [...fb.body, ...fb.methods]) {
    strucpp.walkAST(root, (node) => {
      visit(node)
    })
  }
  if (patches.length === 0) return source
  if (bindings > 0) {
    const lastVar = fb.varBlocks[fb.varBlocks.length - 1]
    const lastStatement = fb.body[fb.body.length - 1]
    if (!lastVar || !lastStatement) return source
    const declareAt = text.end(lastVar.sourceSpan)
    patches.push({ start: declareAt, end: declareAt, text: ` VAR ${BOUND_FLAG} : BOOL; ${shadows.join(' ')} END_VAR` })
    let flagAt = text.end(lastStatement.sourceSpan)
    const semicolon = /^\s*;/.exec(source.slice(flagAt))
    if (semicolon) flagAt += semicolon[0].length
    const lastPatch = patches.find((p) => p.start <= flagAt && p.end >= flagAt && p.start !== p.end)
    if (lastPatch) lastPatch.text += ` ${BOUND_FLAG} := TRUE;`
    else patches.push({ start: flagAt, end: flagAt, text: ` ${BOUND_FLAG} := TRUE;` })
  }
  return applyPatches(source, patches)
}
