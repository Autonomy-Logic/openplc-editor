import { WarningIcon } from '../../../../../../assets/icons/interface/Warning'
import { Modal, ModalContent, ModalTitle } from '../../../../../_molecules/modal'

type SwitchVplcModalProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  connectedName: string | undefined
  pendingName: string | undefined
  onConfirm: () => void
  onCancel: () => void
}

/** Confirms leaving the connected vPLC before another target is selected. */
const SwitchVplcModal = ({
  open,
  onOpenChange,
  connectedName,
  pendingName,
  onConfirm,
  onCancel,
}: SwitchVplcModalProps) => (
  <Modal open={open} onOpenChange={onOpenChange}>
    <ModalContent className='flex h-[320px] w-[400px] select-none flex-col items-center justify-evenly rounded-lg'>
      <ModalTitle className='hidden'>Switch vPLC</ModalTitle>
      <div className='flex select-none flex-col items-center gap-6 p-4'>
        <WarningIcon className='h-[60px] w-[60px]' />
        <div className='text-center'>
          <p className='text-sm font-medium text-neutral-900 dark:text-neutral-100'>
            You are currently connected to <strong>{connectedName}</strong>.
          </p>
          <p className='mt-2 text-sm text-neutral-600 dark:text-neutral-400'>
            To switch to <strong>{pendingName}</strong>, you must disconnect from the current vPLC first.
          </p>
        </div>

        <div className='flex w-full flex-col gap-2'>
          <button
            onClick={onConfirm}
            className='w-full rounded-lg bg-brand px-4 py-2 text-center text-sm font-medium text-white hover:bg-brand-medium-dark'
          >
            Disconnect and Switch
          </button>
          <button
            onClick={onCancel}
            className='w-full rounded-lg bg-neutral-100 px-4 py-2 text-center text-sm font-medium text-neutral-1000 hover:bg-neutral-200 dark:bg-neutral-850 dark:text-neutral-100'
          >
            Cancel
          </button>
        </div>
      </div>
    </ModalContent>
  </Modal>
)

export { SwitchVplcModal }
