import type { UserLibrary } from '../../../middleware/shared/ports/library-types'
import type { PLCPou, PLCVariable, PLCVariableType } from '../../../middleware/shared/ports/types'
import { getVariableRestrictionType } from '../PLC/validate-variable-type'
import { hasLegacyInOutOutputHandle } from './in-out-pin-rules'

/** A pin as a placed block reads it from its `data.variant`. */
export interface PlacedBlockPin {
  id?: string
  name: string
  class: string
  type: { definition: string; value: string }
}

/** The signature a placed block carries in `data.variant`. */
export interface PlacedBlockVariant {
  name: string
  type: string
  variables: PlacedBlockPin[]
}

/** A pin of a block rebuilt from its POU: the POU's variable with its type upper-cased as placed blocks store it. */
export type DefinitionPin = Omit<PLCVariable, 'type'> & {
  type: Omit<PLCVariableType, 'definition'> & { definition: string }
}

/** The minimum of a diagram node these helpers read. */
export interface DiagramNodeLike {
  id: string
  type?: string
  data: Record<string, unknown>
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

/** The variant of a placed block, or undefined when `data` carries none. */
export function placedBlockVariant(data: unknown): PlacedBlockVariant | undefined {
  const variant = isRecord(data) ? data.variant : undefined
  if (!isRecord(variant) || typeof variant.name !== 'string' || !Array.isArray(variant.variables)) return undefined
  const pins: unknown[] = variant.variables
  const variables: PlacedBlockPin[] = []
  for (const pin of pins) {
    if (!isRecord(pin) || typeof pin.name !== 'string') continue
    const type = isRecord(pin.type) ? pin.type : {}
    variables.push({
      ...(typeof pin.id === 'string' ? { id: pin.id } : {}),
      name: pin.name,
      class: text(pin.class),
      type: { definition: text(type.definition), value: text(type.value) },
    })
  }
  return { name: variant.name, type: text(variant.type), variables }
}

/** The project POU a placed block's variant names, when the project defines it as a user library entry. */
export function blockDefinitionOf(
  variant: { name: string; type: string },
  userLibraries: readonly UserLibrary[],
  pous: readonly PLCPou[],
): PLCPou | undefined {
  const libMatch = userLibraries.find((lib) => lib.name === variant.name && lib.type === variant.type)
  if (!libMatch) return undefined
  return pous.find((pou) => pou.name === libMatch.name)
}

const PIN_CLASSES: ReadonlySet<string> = new Set(['input', 'output', 'inOut'])
const EXECUTION_PINS: ReadonlySet<string> = new Set(['OUT', 'EN', 'ENO'])

const pinKey = (pin: { name: string; class?: string; type: { definition: string; value: string } }): string =>
  `${pin.name}|${pin.class}|${pin.type.definition}|${pin.type.value?.toLowerCase()}`

/**
 * True when a placed block no longer matches the project POU it names: its pins, a function's return type, or the
 * two-sided geometry of a legacy in-out pin. This is what the editors mark with the "update block" badge.
 */
export function blockDivergesFromDefinition(
  node: DiagramNodeLike,
  userLibraries: readonly UserLibrary[],
  pous: readonly PLCPou[],
): boolean {
  const variant = placedBlockVariant(node.data)
  if (!variant) return false
  const originalPou = blockDefinitionOf(variant, userLibraries, pous)
  if (!originalPou) return false

  const originalPins = (originalPou.interface?.variables ?? []).filter((variable) =>
    PIN_CLASSES.has(variable.class || ''),
  )
  const currentPins = variant.variables.filter(
    (variable) => PIN_CLASSES.has(variable.class || '') && !EXECUTION_PINS.has(variable.name),
  )

  if (originalPou.pouType === 'function') {
    const outType = variant.variables.find((v) => v.name === 'OUT')?.type.value.toUpperCase()
    const returnType = originalPou.interface?.returnType?.toUpperCase()
    if (!outType || !returnType || outType !== returnType) return true
  }

  const current = new Set(currentPins.map(pinKey))
  return (
    originalPins.length !== currentPins.length ||
    !originalPins.every((variable) => current.has(pinKey(variable))) ||
    hasLegacyInOutOutputHandle(node)
  )
}

/** The pins a block rebuilt from `pou` gets, before a function's `OUT`: each variable with its type upper-cased. */
export function definitionPins(pou: PLCPou): DefinitionPin[] {
  return (pou.interface?.variables ?? []).map((variable) => {
    const value = variable.type.value.toUpperCase()
    const type =
      variable.type.definition === 'array'
        ? { ...variable.type, value, data: variable.type.data }
        : { value, definition: variable.type.definition }
    return { ...variable, type }
  })
}

/** The `OUT` pin a block of the function `pou` draws for its return value. */
export function functionOutPin(pou: PLCPou): DefinitionPin {
  const returnType = pou.interface?.returnType ?? ''
  const restriction = getVariableRestrictionType(returnType)
  return {
    name: 'OUT',
    class: 'output',
    type: { definition: restriction.definition ?? 'derived', value: returnType.toUpperCase() },
    location: '',
    documentation: '',
    debug: false,
  }
}
