import type { PLCVariable } from '../../../middleware/shared/ports/types'
import type { SfcChart } from '../../../middleware/shared/utils/sfc-layout/model'
import {
  mergeSfcRuntimeVariables,
  planSfc,
  SFC_ACTION_TYPE,
  SFC_STEP_TYPE,
  sfcRuntimeVariables,
} from '../../../middleware/shared/utils/sfc-layout/plan'

const SFC_TYPES: readonly string[] = [SFC_STEP_TYPE, SFC_ACTION_TYPE]

function sfcTypeOf(variable: PLCVariable): string | undefined {
  if (variable.type.definition !== 'derived' && variable.type.definition !== 'user-data-type') return undefined
  const name = variable.type.value.toUpperCase()
  return SFC_TYPES.includes(name) ? name : undefined
}

/**
 * The variables of an SFC POU with the ones its chart needs in place: an SFC_STEP per step, an SFC_ACTION per action
 * block of the POU and per variable whose qualifiers need memory. Returns `variables` itself when nothing changes. A
 * needed name already taken by another variable is left as it is; the build reports it.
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
