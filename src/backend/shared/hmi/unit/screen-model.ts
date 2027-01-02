/**
 * What the HMI build reads from a screen or widget block, from the STruC++ parser's syntax tree: elements declared
 * with their initializer texts, bindings in the body, references to PLC variables and where generated methods go.
 */
import { lastOf } from '@root/middleware/shared/utils/hmi/last-of'
import type { FunctionBlockDeclaration, Statement, VariableExpression } from 'strucpp'

import { SourceText } from '../../../../middleware/shared/utils/hmi/st-source-text'
import { loadStrucpp } from '../../library/strucpp-runtime'

/** An element: a VAR of a widget type. */
export interface HmiElementDecl {
  /** Name as written. */
  name: string
  /** Type as written. */
  type: string
  /** Initializer values as ST text, by upper-case property name. */
  props: ReadonlyMap<string, string>
  /** The initializer's properties in order, names as written. */
  propList: ReadonlyArray<{ name: string; value: string }>
}

/** `Element.Property := Variable;` in the body. */
export interface HmiBinding {
  element: string
  property: string
  /** Bound variable as written: a global, `List.Member` or `Instance.Program.Var`. */
  variable: string
}

export interface HmiBlockModel {
  /** Name as written. */
  name: string
  /** Base block as written; empty when there is none. */
  extends: string
  /** `{attribute 'hmi_theme' := '<Name>'}` on the block. */
  theme?: string
  elements: readonly HmiElementDecl[]
  bindings: readonly HmiBinding[]
  /** Every `A.B` read or written anywhere in the block, upper-case, where A is not a variable of the block. */
  references: ReadonlySet<string>
  /** Every `Element.Member` the block's body or methods assign, upper-case, where Element is a variable of the block. */
  assigned: ReadonlySet<string>
  /** Upper-case names of every variable the block declares, elements included. */
  declared: ReadonlySet<string>
  /** Upper-case names of the block's methods. */
  methods: ReadonlySet<string>
  /** Offset where generated methods are inserted: after the declarations, before methods and body. */
  insertAt: number
  /** Offsets of the block's code: from its first statement, absent when it has none, to its END_FUNCTION_BLOCK. */
  bodyStart?: number
  bodyEnd: number
  /** A method is written after the block's code starts. */
  methodAfterBody: boolean
}

export type HmiBlockParse = { ok: true; model: HmiBlockModel } | { ok: false; errors: string[] }

function isVariableExpression(node: object): node is VariableExpression {
  return 'kind' in node && node.kind === 'VariableExpression'
}

/** Every VariableExpression under a node. */
function variableExpressions(node: unknown, out: VariableExpression[] = []): VariableExpression[] {
  if (Array.isArray(node)) {
    for (const item of node) variableExpressions(item, out)
  } else if (typeof node === 'object' && node !== null) {
    if (isVariableExpression(node)) out.push(node)
    for (const value of Object.values(node)) variableExpressions(value, out)
  }
  return out
}

type AssignmentStatement = Extract<Statement, { kind: 'AssignmentStatement' }>

function isAssignment(node: object): node is AssignmentStatement {
  return 'kind' in node && node.kind === 'AssignmentStatement'
}

/** Every assignment statement under a node, nested statements included. */
function assignmentStatements(node: unknown, out: AssignmentStatement[] = []): AssignmentStatement[] {
  if (Array.isArray(node)) {
    for (const item of node) assignmentStatements(item, out)
  } else if (typeof node === 'object' && node !== null) {
    if (isAssignment(node)) out.push(node)
    for (const value of Object.values(node)) assignmentStatements(value, out)
  }
  return out
}

/** `A.B` with nothing else: no subscripts, dereference or deeper fields. */
function plainField(v: VariableExpression): string | undefined {
  if (v.subscripts.length > 0 || v.isDereference || v.fieldAccess.length !== 1) return undefined
  if (v.accessChain !== undefined && v.accessChain.some((step) => step.kind !== 'field')) return undefined
  return `${v.name}.${v.fieldAccess[0]}`
}

/**
 * A variable named by fields and integer-literal subscripts only: a global, `List.Member`,
 * `Instance.Program.Var`, `Block.Pin`, `Struct.Field`, `Array[3]` or `Matrix[2,1]`, or the long form.
 */
function plainPath(v: VariableExpression): boolean {
  if (v.isDereference) return false
  if (v.accessChain === undefined) return v.subscripts.length === 0
  return v.accessChain.every(
    (step) =>
      step.kind === 'field' ||
      (step.kind === 'subscript' &&
        step.indices.length > 0 &&
        step.indices.every((index) => index.kind === 'LiteralExpression')),
  )
}

function bindingOf(statement: Statement, text: SourceText): HmiBinding | undefined {
  if (statement.kind !== 'AssignmentStatement') return undefined
  const { target, value } = statement
  if (!isVariableExpression(target) || !isVariableExpression(value)) return undefined
  if (plainField(target) === undefined || !plainPath(value)) return undefined
  const [element, property] = text
    .slice(target.sourceSpan)
    .split('.')
    .map((s) => s.trim())
  return { element, property, variable: text.slice(value.sourceSpan).replace(/\s+/g, '') }
}

function modelOf(
  fb: FunctionBlockDeclaration,
  text: SourceText,
  isWidgetType: (type: string) => boolean,
): HmiBlockModel {
  const elements: HmiElementDecl[] = []
  const locals = new Set<string>()
  for (const block of fb.varBlocks) {
    for (const decl of block.declarations) {
      decl.names.forEach((name, i) => {
        locals.add(name)
        if (block.blockType !== 'VAR' || !isWidgetType(decl.type.name)) return
        const props = new Map<string, string>()
        const propList: Array<{ name: string; value: string }> = []
        const init = decl.initialValue
        if (init?.kind === 'StructInitializerExpression')
          for (const element of init.elements) {
            const value = text.slice(element.value.sourceSpan)
            props.set(element.name, value)
            propList.push({
              name: /^\s*([A-Za-z_]\w*)/.exec(text.slice(element.sourceSpan))?.[1] ?? element.name,
              value,
            })
          }
        const nameSpan = decl.nameSpans?.[i]
        elements.push({
          name: nameSpan ? text.slice(nameSpan) : name,
          type: text.slice(decl.type.sourceSpan),
          props,
          propList,
        })
      })
    }
  }
  const references = new Set<string>()
  for (const v of variableExpressions([fb.body, fb.methods, fb.properties])) {
    if (locals.has(v.name) || v.fieldAccess.length === 0) continue
    references.add(`${v.name}.${v.fieldAccess[0]}`)
  }
  const assigned = new Set<string>()
  for (const { target } of assignmentStatements([fb.body, fb.methods, fb.properties])) {
    if (isVariableExpression(target) && locals.has(target.name) && target.fieldAccess.length > 0)
      assigned.add(`${target.name}.${target.fieldAccess[0]}`.toUpperCase())
  }
  const bindings = fb.body.flatMap((s) => {
    const b = bindingOf(s, text)
    return b ? [b] : []
  })
  const lastVar = lastOf(fb.varBlocks)
  const firstAfter = [...fb.methods.map((m) => m.sourceSpan), ...fb.body.map((s) => s.sourceSpan)]
    .map((span) => text.start(span))
    .sort((a, b) => a - b)[0]
  const end = lastBlockEnd(text.text, text.end(fb.sourceSpan))
  const model: HmiBlockModel = {
    name: text.slice(fb.sourceSpan).match(/FUNCTION_BLOCK\s+(?:(?:ABSTRACT|FINAL)\s+)?([A-Za-z_]\w*)/i)?.[1] ?? fb.name,
    extends: fb.extends ?? '',
    elements,
    bindings,
    references,
    assigned,
    declared: locals,
    methods: new Set(fb.methods.map((m) => m.name.toUpperCase())),
    insertAt: lastVar ? text.end(lastVar.sourceSpan) : (firstAfter ?? end),
    bodyEnd: end,
    methodAfterBody: false,
  }
  const bodyStart = fb.body.map((statement) => text.start(statement.sourceSpan)).sort((a, b) => a - b)[0]
  if (bodyStart !== undefined) {
    model.bodyStart = bodyStart
    model.methodAfterBody = fb.methods.some((m) => text.start(m.sourceSpan) > bodyStart)
  }
  const theme = fb.attributes?.find((a) => a.name.toLowerCase() === 'hmi_theme')?.value
  if (theme !== undefined) model.theme = theme
  return model
}

/**
 * Reads a screen or widget block: the source must declare exactly one FUNCTION_BLOCK and nothing else. Widget types
 * (upper-case names) decide which variables are elements.
 */
export function parseHmiBlock(source: string, isWidgetType: (type: string) => boolean): HmiBlockParse {
  const parsed = loadStrucpp().parse(source)
  if (parsed.errors.length > 0 || !parsed.ast)
    return { ok: false, errors: parsed.errors.map((e) => `line ${e.line}: ${e.message}`) }
  const unit = parsed.ast
  const others =
    unit.programs.length +
    unit.functions.length +
    unit.interfaces.length +
    unit.types.length +
    unit.configurations.length +
    unit.globalVarBlocks.length
  if (unit.functionBlocks.length !== 1 || others > 0)
    return { ok: false, errors: ['the file must declare exactly one FUNCTION_BLOCK and nothing else'] }
  return { ok: true, model: modelOf(unit.functionBlocks[0], new SourceText(source), isWidgetType) }
}

/** Where the last END_FUNCTION_BLOCK that starts at or before `from` starts in `source`, in any case; -1 without one. */
function lastBlockEnd(source: string, from: number): number {
  let found = -1
  for (const match of source.matchAll(/END_FUNCTION_BLOCK/gi)) {
    if (match.index > from) break
    found = match.index
  }
  return found
}
