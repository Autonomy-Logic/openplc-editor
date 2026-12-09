import { PlusIcon, TrashIcon } from '@radix-ui/react-icons'
import { useOpenPLCStore } from '@root/frontend/store'
import { CERTIFICATES_TAB_NAME } from '@root/frontend/store/slices/tabs/utils'
import { cn } from '@root/frontend/utils/cn'
import type { PLCProjectCertificate } from '@root/middleware/shared/ports/types'
import {
  certificateListBytes,
  formatCertificateKiB,
  MAX_PROJECT_CERTIFICATES,
  shortCertificateFingerprint,
} from '@root/middleware/shared/utils/certificates'
import { Upload } from 'lucide-react'
import { useState } from 'react'

import { TOOLBAR_BUTTON_CLASS } from '../device/remote-device'
import { CertificateDialog, type CertificateDialogMode } from './certificate-dialog'
import { RemoveCertificateDialog } from './remove-certificate-dialog'
import { useCertificateDetails } from './use-certificate-details'

const NO_CERTIFICATES: readonly PLCProjectCertificate[] = []

const HEADER_CELL = 'px-3 py-2 text-left text-xs font-medium text-neutral-700 dark:text-neutral-300'

interface CertificateRowProps {
  entry: PLCProjectCertificate
  onReplace: () => void
  onRemove: () => void
}

/** One row of the list: the name as stored, the blocks, the size and the shortened SHA-256 fingerprint, as text. */
const CertificateRow = ({ entry, onReplace, onRemove }: CertificateRowProps) => {
  const details = useCertificateDetails(entry.pem)
  return (
    <tr data-testid={`project-cert-row-${entry.name}`} className='border-t border-neutral-200 dark:border-neutral-700'>
      <td className='break-all px-3 py-2 text-sm text-neutral-900 dark:text-neutral-100'>{entry.name}</td>
      <td className='px-3 py-2 text-sm text-neutral-600 dark:text-neutral-400'>{details?.blocks ?? '-'}</td>
      <td className='whitespace-nowrap px-3 py-2 text-sm text-neutral-600 dark:text-neutral-400'>
        {details !== null ? formatCertificateKiB(details.bytes) : '-'}
      </td>
      <td
        className='whitespace-nowrap px-3 py-2 font-mono text-xs text-neutral-500 dark:text-neutral-500'
        title={details?.fingerprint}
      >
        {details !== null ? shortCertificateFingerprint(details.fingerprint) : '-'}
      </td>
      <td className='px-3 py-2 text-right'>
        <div className='flex justify-end gap-1'>
          <button
            type='button'
            data-testid={`project-cert-replace-${entry.name}`}
            onClick={onReplace}
            className={TOOLBAR_BUTTON_CLASS}
          >
            <Upload className='h-3.5 w-3.5' />
            Replace
          </button>
          <button
            type='button'
            data-testid={`project-cert-remove-${entry.name}`}
            onClick={onRemove}
            className={TOOLBAR_BUTTON_CLASS}
          >
            <TrashIcon className='h-3.5 w-3.5' />
            Remove
          </button>
        </div>
      </td>
    </tr>
  )
}

/**
 * Device > Certificates: the project certificate list, whose entries MQTT_CLIENT refers to by name. Adds and replaces
 * go through the dialog's checks, and a removal asks for confirmation first.
 */
const CertificatesEditor = () => {
  const certificates = useOpenPLCStore((s) => s.project.data.certificates) ?? NO_CERTIFICATES
  const { addCertificate, replaceCertificate, removeCertificate } = useOpenPLCStore((s) => s.projectActions)
  const addFile = useOpenPLCStore((s) => s.fileActions.addFile)
  const handleFileAndWorkspaceSavedState = useOpenPLCStore(
    (s) => s.sharedWorkspaceActions.handleFileAndWorkspaceSavedState,
  )
  const [dialog, setDialog] = useState<CertificateDialogMode | null>(null)
  const [removing, setRemoving] = useState<string | null>(null)

  const full = certificates.length >= MAX_PROJECT_CERTIFICATES
  const totalBytes = certificateListBytes(certificates)

  const markUnsaved = () => {
    addFile({ name: CERTIFICATES_TAB_NAME, type: 'resource', filePath: CERTIFICATES_TAB_NAME })
    handleFileAndWorkspaceSavedState(CERTIFICATES_TAB_NAME)
  }

  const handleSave = (entry: PLCProjectCertificate) => {
    const result = dialog?.kind === 'replace' ? replaceCertificate(dialog.entry.name, entry.pem) : addCertificate(entry)
    if (!result.ok) return
    markUnsaved()
    setDialog(null)
  }

  const handleRemove = () => {
    if (removing === null) return
    if (removeCertificate(removing).ok) markUnsaved()
    setRemoving(null)
  }

  return (
    <div className='flex h-full w-full flex-col overflow-auto p-8'>
      <div className='mb-6'>
        <h2 className='text-xl font-semibold text-neutral-1000 dark:text-white'>Certificates</h2>
        <p className='mt-1 max-w-2xl text-sm text-neutral-600 dark:text-neutral-400'>
          CA and client certificates of this project. MQTT_CLIENT refers to a certificate by its name, in its CA_CERT
          and CLIENT_CERT inputs, and the build carries the list to the device. Private keys are never kept here:
          MQTT_CLIENT takes the key on its CLIENT_KEY input.
        </p>
      </div>

      <div className='flex flex-col gap-4'>
        <div className='flex items-center gap-3'>
          <button
            type='button'
            data-testid='project-cert-add'
            disabled={full}
            onClick={() => setDialog({ kind: 'add' })}
            className={cn(
              'flex w-fit items-center gap-2 rounded-md bg-brand px-3 py-2 text-sm font-medium text-white hover:bg-brand-medium-dark',
              full && 'cursor-not-allowed opacity-50 hover:bg-brand',
            )}
          >
            <PlusIcon className='h-4 w-4' />
            Add Certificate
          </button>
          <span className='text-xs text-neutral-500 dark:text-neutral-400'>
            {certificates.length} of {MAX_PROJECT_CERTIFICATES} certificates, {formatCertificateKiB(totalBytes)} of 64
            KiB
          </span>
        </div>

        {full && (
          <p className='text-xs text-neutral-500 dark:text-neutral-400'>
            The list holds 16 certificates, the most a project can hold. Remove one to add another.
          </p>
        )}

        {certificates.length === 0 ? (
          <p className='text-sm text-neutral-500 dark:text-neutral-400'>
            No certificates in this project. Add the CA certificate of a broker signed by a private CA, or the client
            certificate a broker asks for.
          </p>
        ) : (
          <div className='overflow-hidden rounded-md border border-neutral-200 dark:border-neutral-700'>
            <table data-testid='project-cert-list' className='w-full'>
              <thead className='bg-neutral-100 dark:bg-neutral-900'>
                <tr>
                  <th className={HEADER_CELL}>Name</th>
                  <th className={HEADER_CELL}>Blocks</th>
                  <th className={HEADER_CELL}>Size</th>
                  <th className={HEADER_CELL}>SHA-256 fingerprint</th>
                  <th className={cn(HEADER_CELL, 'text-right')}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {certificates.map((entry) => (
                  <CertificateRow
                    key={entry.name}
                    entry={entry}
                    onReplace={() => setDialog({ kind: 'replace', entry })}
                    onRemove={() => setRemoving(entry.name)}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {dialog !== null && (
        <CertificateDialog mode={dialog} list={certificates} onSave={handleSave} onClose={() => setDialog(null)} />
      )}
      {removing !== null && (
        <RemoveCertificateDialog name={removing} onConfirm={handleRemove} onCancel={() => setRemoving(null)} />
      )}
    </div>
  )
}

export { CertificatesEditor }
