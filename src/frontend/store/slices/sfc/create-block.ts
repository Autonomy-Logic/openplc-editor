import { validatePouOrDataTypeName } from '../../../components/_features/[workspace]/create-element/hooks/use-name-validation'
import type { RootState } from '../..'
import type { SfcBlock } from './types'

type BlockCreationState = Pick<RootState, 'project' | 'pouActions' | 'libraryActions' | 'sfcBlockActions'>

/**
 * Creates action or transition block `block.name` in the SFC POU `block.pou`: a function block (action) or a BOOL
 * function (transition) in the block's language, kept out of the library, and registered as a block of the POU.
 */
export function createSfcBlock(state: BlockCreationState, block: SfcBlock): { ok: boolean; message?: string } {
  const valid = validatePouOrDataTypeName(block.name)
  if (valid !== true) return { ok: false, message: valid }
  const owner = state.project.data.pous.find((pou) => pou.name === block.pou)
  if (!owner) return { ok: false, message: `POU ${block.pou} does not exist` }
  if (owner.body.language !== 'sfc') return { ok: false, message: `${block.pou} is not an SFC POU` }
  const created = state.pouActions.create({
    type: block.kind === 'action' ? 'function-block' : 'function',
    name: block.name,
    language: block.language,
  })
  if (!created.ok) return created
  state.libraryActions.removeUserLibrary(block.name)
  return state.sfcBlockActions.create(block)
}
