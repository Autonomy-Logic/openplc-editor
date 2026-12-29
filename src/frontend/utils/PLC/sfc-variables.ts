import type { PLCVariable } from '../../../middleware/shared/ports/types'
import type { SfcChart } from '../../../middleware/shared/utils/sfc-layout/model'
import {
  mergeSfcRuntimeVariables,
  planSfc,
  SFC_ACTION_TYPE,
  SFC_STEP_TYPE,
  type SfcRuntimeVariable,
  sfcRuntimeVariables,
} from '../../../middleware/shared/utils/sfc-layout/plan'

const SFC_TYPES: readonly string[] = [SFC_STEP_TYPE, SFC_ACTION_TYPE]

/** The variable's SFC runtime type (SFC_STEP, SFC_ACTION), or undefined for any other type. */
export function sfcTypeOf(variable: PLCVariable): string | undefined {
  if (variable.type.definition !== 'derived' && variable.type.definition !== 'user-data-type') return undefined
  const name = variable.type.value.toUpperCase()
  return SFC_TYPES.includes(name) ? name : undefined
}

/**
 * POU variables with an SFC_STEP per step and an SFC_ACTION per action block and stateful variable action.
 * Returns `variables` when unchanged. A taken name is kept; the build reports it.
 */
export function withSfcRuntimeVariables(
  variables: PLCVariable[],
  chart: SfcChart,
  actionBlocks: readonly string[],
): PLCVariable[] {
  const runtime = sfcRuntimeVariables(planSfc(chart), actionBlocks)
  const merged = mergeSfcRuntimeVariables(variables, runtime, {
    name: (variable) => variable.name,
    sfcType: sfcTypeOf,
    create: (needed): PLCVariable => ({
      name: needed.name,
      class: 'local',
      type: { definition: 'derived', value: needed.type },
      location: '',
      documentation: '',
      ...(needed.initialValue !== undefined ? { initialValue: needed.initialValue } : {}),
    }),
    withInitialValue: (variable, initialValue): PLCVariable => {
      if ((variable.initialValue ?? undefined) === initialValue) return variable
      const copy = { ...variable }
      if (initialValue === undefined) delete copy.initialValue
      else copy.initialValue = initialValue
      return copy
    },
  }).variables
  const unchanged =
    merged.length === variables.length && merged.every((variable, index) => variable === variables[index])
  return unchanged ? variables : merged
}

/** The chart's runtime variable that `variable` is: same name and SFC type. Undefined for any other variable. */
export function sfcRuntimeVariableOf(
  variable: PLCVariable,
  chart: SfcChart,
  actionBlocks: readonly string[],
): SfcRuntimeVariable | undefined {
  const type = sfcTypeOf(variable)
  if (type === undefined) return undefined
  const name = variable.name.toUpperCase()
  return sfcRuntimeVariables(planSfc(chart), actionBlocks).find(
    (needed) => needed.name.toUpperCase() === name && needed.type === type,
  )
}

/** Runtime variables of the chart that `variables` does not declare with their SFC type. */
export function missingSfcRuntimeVariables(
  variables: readonly PLCVariable[],
  chart: SfcChart,
  actionBlocks: readonly string[],
): SfcRuntimeVariable[] {
  const declared = new Map(variables.map((variable) => [variable.name.toUpperCase(), sfcTypeOf(variable)]))
  return sfcRuntimeVariables(planSfc(chart), actionBlocks).filter(
    (needed) => declared.get(needed.name.toUpperCase()) !== needed.type,
  )
}

/** What a runtime variable is for, in a refusal message. */
export function sfcRuntimeVariableRole(variable: SfcRuntimeVariable): string {
  return variable.type === SFC_STEP_TYPE ? 'a step of the chart' : 'an action of the chart'
}
