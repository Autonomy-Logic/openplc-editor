import type { PLCMonitorTable } from '../../../../../../middleware/shared/ports/types'
import { Modal, ModalContent } from '../../../../_molecules/modal'

type CloseTableDialogProps = {
  table: PLCMonitorTable | null
  onConfirm: () => void
  onCancel: () => void
}

const CloseTableDialog = ({ table, onConfirm, onCancel }: CloseTableDialogProps) => (
  <Modal
    open={table !== null}
    onOpenChange={(open) => {
      if (!open) onCancel()
    }}
  >
    <ModalContent className='flex w-[340px] select-none flex-col items-center gap-5 rounded-lg'>
      <div className='flex flex-col gap-2'>
        <p className='w-full text-center text-sm font-bold text-gray-600 dark:text-neutral-100'>
          Close {table?.name ?? 'this table'}?
        </p>
        <p className='w-full text-center text-xs text-gray-500 dark:text-neutral-400'>
          The table and its {table?.entries.length ?? 0} {table?.entries.length === 1 ? 'tag' : 'tags'} leave the
          project. The variables themselves are not changed.
        </p>
      </div>
      <div className='flex w-[220px] flex-col gap-2 text-sm'>
        <button
          type='button'
          onClick={onConfirm}
          className='w-full rounded-lg bg-brand px-4 py-2 text-center font-medium text-white'
        >
          Close table
        </button>
        <button
          type='button'
          onClick={onCancel}
          className='w-full rounded-md bg-neutral-100 px-4 py-2 font-medium dark:bg-neutral-850 dark:text-neutral-100'
        >
          Cancel
        </button>
      </div>
    </ModalContent>
  </Modal>
)

export { CloseTableDialog }
