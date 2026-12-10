import type { CompilationUnit, Expression, ProjectModel, TypeDeclaration, TypeReference, VarBlock } from 'strucpp'

/** A variable declaration of STruC++'s project model. */
type ModelVariable = ProjectModel['configurations'][number]['globalVars'][number]

/** A named type's definition, as the compiled unit declares it. */
type TypeDefinition = TypeDeclaration['definition']

/** The parts of STruC++'s compiled unit the count reads: named types and global constants. */
export type InstanceCountUnit = Pick<CompilationUnit, 'types' | 'globalVarBlocks' | 'configurations'>

/** The MQTT library's client function block, whose instances the count finds. */
const CLIENT_TYPE = 'MQTT_CLIENT'

/** Prefix of STruC++'s synthetic type name for an inline fixed-size array. */
const INLINE_ARRAY_PREFIX = '__INLINE_ARRAY_'

/** `name` without a namespace qualifier, upper case. */
const localName = (name: string): string => (name.split('.').pop() ?? name).toUpperCase()

/**
 * The integer value of a constant expression, as STruC++ evaluates array bounds: integer literals, named constants,
 * parentheses, unary minus and `+ - * / MOD`, division rounded down. `null` when it is not such an expression.
 */
function constantInteger(expression: Expression | undefined, constants: ReadonlyMap<string, number>): number | null {
  if (expression === undefined) return null
  switch (expression.kind) {
    case 'LiteralExpression':
      return typeof expression.value === 'number' && Number.isSafeInteger(expression.value) ? expression.value : null
    case 'ParenthesizedExpression':
      return constantInteger(expression.expression, constants)
    case 'VariableExpression':
      return expression.fieldAccess.length === 0 && expression.subscripts.length === 0
        ? (constants.get(expression.name.toUpperCase()) ?? null)
        : null
    case 'UnaryExpression': {
      const operand = constantInteger(expression.operand, constants)
      if (operand === null) return null
      if (expression.operator === '-') return -operand
      return expression.operator === '+' ? operand : null
    }
    case 'BinaryExpression': {
      const left = constantInteger(expression.left, constants)
      const right = constantInteger(expression.right, constants)
      if (left === null || right === null) return null
      switch (expression.operator) {
        case '+':
          return left + right
        case '-':
          return left - right
        case '*':
          return left * right
        case '/':
          return right === 0 ? null : Math.floor(left / right)
        case 'MOD':
          return right === 0 ? null : left % right
        default:
          return null
      }
    }
    default:
      return null
  }
}

/** Integer values of the unit's global constants (`VAR_GLOBAL CONSTANT`, file level and in configurations), by upper-case name. */
function globalConstants(unit: InstanceCountUnit): Map<string, number> {
  const constants = new Map<string, number>()
  const blocks: VarBlock[] = [
    ...unit.globalVarBlocks,
    ...unit.configurations.flatMap((configuration) => configuration.varBlocks),
  ]
  for (const block of blocks) {
    if (!block.isConstant) continue
    for (const declaration of block.declarations) {
      const value = constantInteger(declaration.initialValue, constants)
      if (value === null) continue
      for (const name of declaration.names) constants.set(name.toUpperCase(), value)
    }
  }
  return constants
}

/** Elements of an array whose dimension sizes are `sizes`; a dimension of unknown or non-positive size counts 1. */
function elementCount(sizes: readonly (number | null)[]): number {
  return sizes.reduce<number>((count, size) => count * (size !== null && size > 0 ? size : 1), 1)
}

/** Size of a dimension from `start` to `end`, or `null` when a bound is unknown. */
const dimensionSize = (start: number | null, end: number | null): number | null =>
  start === null || end === null ? null : end - start + 1

/**
 * MQTT_CLIENT instances a compiled program holds: those reachable from the configuration's program instances and
 * globals, array elements multiplied out and user function blocks and named types walked into. Array bounds resolve
 * as STruC++ resolves them, global constants included; a dimension whose bounds stay unresolved counts 1. `VAR_IN_OUT`,
 * `VAR_EXTERNAL` and references are not instances.
 */
export function countMqttClientInstances(model: ProjectModel, unit: InstanceCountUnit | undefined): number {
  const types = unit?.types ?? []
  const constants = unit === undefined ? new Map<string, number>() : globalConstants(unit)
  const typeByName = new Map(types.map((declaration) => [declaration.name.toUpperCase(), declaration.definition]))
  const memo = new Map<string, number>()
  const visiting = new Set<string>()

  const ofTypeName = (name: string): number => {
    const key = localName(name)
    if (key === CLIENT_TYPE) return 1
    const known = memo.get(key)
    if (known !== undefined) return known
    if (visiting.has(key)) return 0
    visiting.add(key)
    const block = model.functionBlocks.get(key)
    const definition = typeByName.get(key)
    let count = 0
    if (block !== undefined) count = sum([...block.inputs, ...block.outputs, ...block.locals], ofVariable)
    else if (definition !== undefined) count = ofDefinition(definition)
    visiting.delete(key)
    memo.set(key, count)
    return count
  }

  const ofReference = (reference: TypeReference): number =>
    reference.referenceKind === 'none' ? ofTypeName(reference.name) : 0

  const ofDefinition = (definition: TypeDefinition): number => {
    switch (definition.kind) {
      case 'ArrayDefinition': {
        const sizes = definition.dimensions.map((dimension) =>
          dimension.isVariableLength
            ? null
            : dimensionSize(constantInteger(dimension.start, constants), constantInteger(dimension.end, constants)),
        )
        return elementCount(sizes) * ofReference(definition.elementType)
      }
      case 'StructDefinition':
        return sum(definition.fields, (field) => field.names.length * ofReference(field.type))
      case 'TypeReference':
        return ofReference(definition)
      default:
        return 0
    }
  }

  const ofVariable = (variable: ModelVariable): number => {
    if (variable.referenceKind !== undefined && variable.referenceKind !== 'none') return 0
    const inlineArray = variable.typeName.toUpperCase().startsWith(INLINE_ARRAY_PREFIX)
    if (variable.arrayDimensions === undefined && !inlineArray) return ofTypeName(variable.typeName)
    if ((variable.elementReferenceChain ?? []).some((kind) => kind !== 'none')) return 0
    const elementType = variable.elementTypeName ?? variable.typeName.slice(INLINE_ARRAY_PREFIX.length)
    const sizes = (variable.arrayDimensions ?? []).map(({ start, end }) => dimensionSize(start, end))
    return elementCount(sizes) * ofTypeName(elementType)
  }

  let total = 0
  for (const configuration of model.configurations) {
    total += sum(configuration.globalVars, ofVariable)
    for (const resource of configuration.resources) {
      for (const task of resource.tasks) {
        for (const instance of task.programInstances) {
          const program = model.programs.get(instance.programType.toUpperCase())
          if (program !== undefined) total += sum(program.varDeclarations, ofVariable)
        }
      }
    }
  }
  return total
}

/** The sum of `count` over `items`. */
function sum<T>(items: readonly T[], count: (item: T) => number): number {
  return items.reduce((total, item) => total + count(item), 0)
}
