import type { Expression, ProjectModel, TypeDeclaration, TypeReference } from 'strucpp'

import { MQTT_CLIENT } from './library/blocks'

/** A variable declaration of STruC++'s project model. */
type ModelVariable = ProjectModel['configurations'][number]['globalVars'][number]

/** A named type's definition, as the compiled unit declares it. */
type TypeDefinition = TypeDeclaration['definition']

const CLIENT_TYPE = MQTT_CLIENT.name.toUpperCase()

/** `name` without a namespace qualifier, upper case. */
const localName = (name: string): string => (name.split('.').pop() ?? name).toUpperCase()

/** The value of an integer literal, signed or not; `null` for any other expression. */
function literalInteger(expression: Expression | undefined): number | null {
  if (expression === undefined) return null
  if (expression.kind === 'LiteralExpression')
    return typeof expression.value === 'number' && Number.isInteger(expression.value) ? expression.value : null
  if (expression.kind === 'UnaryExpression' && expression.operator === '-') {
    const value = literalInteger(expression.operand)
    return value === null ? null : -value
  }
  return null
}

/** Elements of an array with `dimensions`, or `null` when a bound is unknown. */
function elementCount(dimensions: readonly { start: number | null; end: number | null }[]): number | null {
  let count = 1
  for (const { start, end } of dimensions) {
    if (start === null || end === null) return null
    count *= Math.max(0, end - start + 1)
  }
  return count
}

/**
 * MQTT_CLIENT instances a compiled program holds: those reachable from the configuration's program instances and
 * globals, array elements multiplied out and user function blocks and named types walked into. `VAR_IN_OUT`,
 * `VAR_EXTERNAL` and references are not instances. An array type whose bounds are not integer literals counts none.
 */
export function countMqttClientInstances(model: ProjectModel, types: readonly TypeDeclaration[]): number {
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
        const elements = elementCount(
          definition.dimensions.map((dimension) => ({
            start: literalInteger(dimension.start),
            end: literalInteger(dimension.end),
          })),
        )
        return elements === null ? 0 : elements * ofReference(definition.elementType)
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
    if (variable.arrayDimensions !== undefined && variable.elementTypeName !== undefined) {
      if ((variable.elementReferenceChain ?? []).some((kind) => kind !== 'none')) return 0
      return (elementCount(variable.arrayDimensions) ?? 0) * ofTypeName(variable.elementTypeName)
    }
    return ofTypeName(variable.typeName)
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
