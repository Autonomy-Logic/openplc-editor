import { WarningIcon } from '../../../../../assets/icons/interface/Warning'
import { Modal, ModalContent } from '../../../../_molecules/modal'

interface RemoveCertificateDialogProps {
  name: string
  onConfirm: () => void
  onCancel: () => void
}

/** Asks before a certificate leaves the list; Cancel, Escape and closing the dialog leave the list as it is. */
export const RemoveCertificateDialog = ({ name, onConfirm, onCancel }: RemoveCertificateDialogProps) => (
  <Modal open onOpenChange={(open) => !open && onCancel()}>
    <ModalContent
      data-testid='project-cert-remove-dialog'
      className='flex w-[300px] select-none flex-col items-center justify-evenly rounded-lg'
    >
      <div className='flex select-none flex-col items-center gap-6'>
        <WarningIcon className='mr-2 mt-2 h-[73px] w-[73px]' />
        <div className='flex flex-col gap-2'>
          <p className='text-m w-full text-center font-bold text-gray-600 dark:text-neutral-100'>
            Remove the certificate "{name}"?
          </p>
          <p className='w-full text-center text-sm text-neutral-700 dark:text-neutral-300'>
            MQTT_CLIENT blocks that use this name will end with "certificate name unknown" after the next upload.
          </p>
        </div>
        <div className='flex w-[200px] flex-col gap-1 space-y-2 text-sm'>
          <button
            type='button'
            data-testid='project-cert-remove-confirm'
            onClick={onConfirm}
            className='w-full rounded-lg bg-brand px-4 py-2 text-center font-medium text-white'
          >
            Remove
          </button>
          <button
            type='button'
            onClick={onCancel}
            className='w-full rounded-md bg-neutral-100 px-4 py-2 font-medium dark:bg-neutral-850 dark:text-neutral-100'
          >
            Cancel
          </button>
        </div>
      </div>
    </ModalContent>
  </Modal>
)
