import { cn } from '@root/frontend/utils/cn'
import type { PLCProjectCertificate } from '@root/middleware/shared/ports/types'
import {
  type CertificateDetails,
  certificateListBytes,
  certificateNamedLike,
  type CertificateNameProblem,
  certificateNameProblem,
  type CertificatePemProblem,
  certificatePemProblem,
  certificateTextBytes,
  formatCertificateKiB,
  holdsPrivateKey,
  MAX_CERTIFICATE_ENTRY_BYTES,
  MAX_CERTIFICATE_LIST_BYTES,
  MAX_CERTIFICATE_NAME_LENGTH,
} from '@root/middleware/shared/utils/certificates'
import { type ChangeEvent, useRef, useState } from 'react'

import { InputWithRef } from '../../../../_atoms/input'
import { Label } from '../../../../_atoms/label'
import { Modal, ModalContent, ModalFooter, ModalHeader, ModalTitle } from '../../../../_molecules/modal'
import { inputStyles, textareaStyles } from '../server/opcua-server/components/certificate-modal'
import { useCertificateDetails } from './use-certificate-details'

const PRIVATE_KEY_MESSAGE =
  "This file holds a private key. Private keys are not stored in the certificate list; pass the key to MQTT_CLIENT's CLIENT_KEY input."

const SECONDARY_BUTTON =
  'h-[32px] w-fit rounded-md border border-neutral-300 bg-white px-4 font-caption text-xs font-medium text-neutral-700 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-200 dark:hover:bg-neutral-700'

const HINT = 'text-xs text-neutral-500 dark:text-neutral-400'

/** What the dialog edits: a new entry, or the PEM of the entry it replaces. */
export type CertificateDialogMode = { kind: 'add' } | { kind: 'replace'; entry: PLCProjectCertificate }

interface CertificateDialogProps {
  mode: CertificateDialogMode
  list: readonly PLCProjectCertificate[]
  onSave: (entry: PLCProjectCertificate) => void
  onClose: () => void
}

function nameMessage(name: string, problem: CertificateNameProblem): string {
  switch (problem.kind) {
    case 'empty':
      return 'Enter a name for the certificate.'
    case 'too-long':
      return `The name has ${problem.length} characters; a name has at most ${MAX_CERTIFICATE_NAME_LENGTH}.`
    case 'invalid-character':
      return `The name "${name}" holds a character that is not allowed. Use only letters, digits, underscore, hyphen and dot.`
  }
}

function pemMessage(problem: CertificatePemProblem): string {
  switch (problem.kind) {
    case 'too-large':
      return `This entry is ${formatCertificateKiB(problem.bytes)}; one certificate entry holds at most 16 KiB.`
    case 'private-key':
      return PRIVATE_KEY_MESSAGE
    case 'too-many-blocks':
      return `This entry holds ${problem.blocks} certificate blocks; one entry holds at most 8.`
    case 'not-certificate':
      return 'This is not a certificate. Only -----BEGIN CERTIFICATE----- blocks are accepted, with nothing but whitespace between them.'
  }
}

/** The box of an entry's blocks, size and full SHA-256 fingerprint. */
const DetailsBox = ({ title, details }: { title: string; details: CertificateDetails }) => (
  <div className='flex flex-col gap-2 rounded-lg border border-neutral-200 bg-neutral-50 p-4 dark:border-neutral-800 dark:bg-neutral-900'>
    <h4 className='font-caption text-xs font-semibold text-neutral-950 dark:text-white'>{title}</h4>
    <div className='space-y-1 break-all text-xs text-neutral-600 dark:text-neutral-400'>
      <p>
        Blocks: {details.blocks}&nbsp;&nbsp;&nbsp;Size: {formatCertificateKiB(details.bytes)}
      </p>
      <p>SHA-256 fingerprint: {details.fingerprint}</p>
    </div>
  </div>
)

/**
 * The Add Certificate and Replace Certificate dialog. A name or PEM that breaks a rule is refused here, with Save
 * disabled; a file over the entry limit is not read, and a private key never enters the PEM field.
 */
export const CertificateDialog = ({ mode, list, onSave, onClose }: CertificateDialogProps) => {
  const replacing = mode.kind === 'replace' ? mode.entry : null
  const [name, setName] = useState(replacing?.name ?? '')
  const [nameTouched, setNameTouched] = useState(false)
  const [pem, setPem] = useState('')
  const [pemRefusal, setPemRefusal] = useState<string | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)

  const currentDetails = useCertificateDetails(replacing?.pem ?? '')
  const newDetails = useCertificateDetails(pem)

  const others = replacing === null ? list : list.filter((entry) => entry !== replacing)
  const nameProblem = certificateNameProblem(name)
  const twin = replacing === null && nameProblem === null ? certificateNamedLike(list, name) : undefined
  const nameError =
    replacing !== null || !nameTouched
      ? null
      : nameProblem !== null
        ? nameMessage(name, nameProblem)
        : twin !== undefined
          ? `The list already holds "${twin.name}", and names are compared without regard to case. Pick another name, or use Replace on that row.`
          : null

  const pemProblem = pem.length > 0 ? certificatePemProblem(pem) : null
  const listBytes = certificateListBytes(others) + certificateTextBytes(pem)
  const pemError =
    pemRefusal ??
    (pemProblem !== null
      ? pemMessage(pemProblem)
      : pem.length > 0 && listBytes > MAX_CERTIFICATE_LIST_BYTES
        ? `With this certificate the list would hold ${formatCertificateKiB(listBytes)}; the list holds at most 64 KiB in total.`
        : null)

  const canSave =
    nameProblem === null &&
    twin === undefined &&
    pem.length > 0 &&
    pemProblem === null &&
    pemRefusal === null &&
    listBytes <= MAX_CERTIFICATE_LIST_BYTES

  const takePem = (text: string) => {
    if (holdsPrivateKey(text)) {
      setPem('')
      setPemRefusal(PRIVATE_KEY_MESSAGE)
      return
    }
    setPem(text)
    setPemRefusal(null)
  }

  const handleFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (file.size > MAX_CERTIFICATE_ENTRY_BYTES) {
      setPem('')
      setPemRefusal(`This file is ${formatCertificateKiB(file.size)}; one certificate entry holds at most 16 KiB.`)
      return
    }
    takePem(await file.text())
  }

  const handleSave = () => {
    if (!canSave) return
    onSave({ name, pem })
  }

  const errors = [nameError, pemError].filter((message): message is string => message !== null)

  return (
    <Modal open onOpenChange={(open) => !open && onClose()}>
      <ModalContent className='max-h-[90vh] w-[550px]' onClose={onClose}>
        <ModalHeader>
          <ModalTitle>{replacing === null ? 'Add Certificate' : 'Replace Certificate'}</ModalTitle>
        </ModalHeader>

        <div className='flex flex-1 flex-col gap-4 overflow-y-auto'>
          <div className='flex flex-col gap-2'>
            <Label className='text-xs font-semibold text-neutral-950 dark:text-white'>Name</Label>
            <InputWithRef
              type='text'
              data-testid='project-cert-name-input'
              value={name}
              disabled={replacing !== null}
              onChange={(event) => {
                setName(event.target.value)
                setNameTouched(true)
              }}
              placeholder='e.g., plant-ca'
              className={cn(inputStyles, 'disabled:opacity-50', nameError !== null && 'border-red-500')}
            />
            {replacing === null && (
              <span className={HINT}>
                1 to 64 characters: letters, digits, underscore, hyphen and dot. MQTT_CLIENT's CA_CERT or CLIENT_CERT
                input uses this name.
              </span>
            )}
          </div>

          {replacing !== null && currentDetails !== null && (
            <DetailsBox title='Current Certificate' details={currentDetails} />
          )}

          <div className='flex flex-col gap-2'>
            <Label className='text-xs font-semibold text-neutral-950 dark:text-white'>Certificate (PEM format)</Label>
            <textarea
              data-testid='project-cert-pem-input'
              value={pem}
              onChange={(event) => takePem(event.target.value)}
              placeholder={'-----BEGIN CERTIFICATE-----\nMIIEpDCCAowCCQC7...\n-----END CERTIFICATE-----'}
              rows={8}
              spellCheck={false}
              className={cn(textareaStyles, pemError !== null && 'border-red-500')}
            />
            <input
              ref={fileInput}
              type='file'
              data-testid='project-cert-file-input'
              accept='.pem,.crt,.cer'
              onChange={(event) => void handleFile(event)}
              className='hidden'
              aria-hidden
              tabIndex={-1}
            />
            <button type='button' onClick={() => fileInput.current?.click()} className={SECONDARY_BUTTON}>
              Browse File...
            </button>
            {replacing === null && (
              <span className={HINT}>
                A .pem, .crt or .cer file holding CERTIFICATE blocks only: at most 8 blocks and 16 KiB per certificate.
                Private keys are refused.
              </span>
            )}
          </div>

          {newDetails !== null && (
            <DetailsBox
              title={replacing === null ? 'Certificate Details' : 'New Certificate Details'}
              details={newDetails}
            />
          )}

          {errors.length > 0 && (
            <div data-testid='project-cert-error' role='alert' className='flex flex-col gap-1 text-xs text-red-600'>
              {errors.map((message) => (
                <p key={message}>{message}</p>
              ))}
            </div>
          )}
        </div>

        <ModalFooter className='mt-4 flex justify-end gap-2'>
          <button type='button' onClick={onClose} className={SECONDARY_BUTTON}>
            Cancel
          </button>
          <button
            type='button'
            data-testid='project-cert-save'
            onClick={handleSave}
            disabled={!canSave}
            className={cn(
              'h-[32px] rounded-md bg-brand px-4 font-caption text-xs font-medium text-white hover:bg-brand-medium-dark',
              !canSave && 'cursor-not-allowed opacity-50',
            )}
          >
            {replacing === null ? 'Add Certificate' : 'Replace Certificate'}
          </button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  )
}
