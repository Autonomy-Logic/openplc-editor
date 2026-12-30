import * as PrimitiveDropdown from '@radix-ui/react-dropdown-menu'

import { ArrowIcon } from '../../../assets/icons/interface/Arrow'
import { useOpenPLCStore } from '../../../store'
import { libraryDataTypeGroups } from '../../../utils/library-data-types'

const ROW =
  'relative flex h-8 w-full cursor-pointer items-center justify-center py-1 outline-none hover:bg-neutral-100 dark:hover:bg-neutral-900'
const LABEL = 'font-caption text-xs font-normal text-neutral-700 dark:text-neutral-500'
const PANEL = 'box h-fit max-h-[300px] w-[200px] overflow-y-auto rounded-lg bg-white outline-none dark:bg-neutral-950'

/**
 * The "Library Data Type" entry of a type picker's dropdown: one submenu per installed library that declares data
 * types, named after the library, with its STRUCT and enumerated types. Renders nothing when no library has any.
 */
export function LibraryDataTypesMenu({ onSelect }: { onSelect: (typeName: string) => void }) {
  const system = useOpenPLCStore((s) => s.libraries.system)
  const groups = libraryDataTypeGroups(system)
  if (groups.length === 0) return null
  return (
    <PrimitiveDropdown.Sub>
      <PrimitiveDropdown.SubTrigger asChild>
        <div className={ROW} data-testid='library-data-types'>
          <span className={LABEL}>Library Data Type</span>
          <ArrowIcon size='md' direction='right' className='absolute right-1' />
        </div>
      </PrimitiveDropdown.SubTrigger>
      <PrimitiveDropdown.Portal>
        <PrimitiveDropdown.SubContent sideOffset={5} className={PANEL}>
          {groups.map((group) => (
            <PrimitiveDropdown.Sub key={group.library}>
              <PrimitiveDropdown.SubTrigger asChild>
                <div className={ROW} data-testid={`library-data-types-${group.library}`}>
                  <span className={`${LABEL} px-5 text-center`}>{group.label}</span>
                  <ArrowIcon size='md' direction='right' className='absolute right-1' />
                </div>
              </PrimitiveDropdown.SubTrigger>
              <PrimitiveDropdown.Portal>
                <PrimitiveDropdown.SubContent sideOffset={5} className={PANEL}>
                  {group.types.map((type) => (
                    <PrimitiveDropdown.Item
                      key={type}
                      onSelect={() => onSelect(type)}
                      className={ROW}
                      data-testid={`library-data-type-${type}`}
                    >
                      <span className={`${LABEL} text-center`}>{type}</span>
                    </PrimitiveDropdown.Item>
                  ))}
                </PrimitiveDropdown.SubContent>
              </PrimitiveDropdown.Portal>
            </PrimitiveDropdown.Sub>
          ))}
        </PrimitiveDropdown.SubContent>
      </PrimitiveDropdown.Portal>
    </PrimitiveDropdown.Sub>
  )
}
