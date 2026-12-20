import * as Popover from '@radix-ui/react-popover'
import { type Dispatch, type FormEvent, type SetStateAction, useMemo, useState } from 'react'

import { ArrowIcon } from '../../../../../assets/icons/interface/Arrow'
import { FBDIcon } from '../../../../../assets/icons/project/FBD'
import { ILIcon } from '../../../../../assets/icons/project/IL'
import { LDIcon } from '../../../../../assets/icons/project/LD'
import { SfcActionBlockIcon, SfcTransitionBlockIcon } from '../../../../../assets/icons/project/SfcBlock'
import { STIcon } from '../../../../../assets/icons/project/ST'
import { useOpenPLCStore } from '../../../../../store'
import type { SfcBlockKind, SfcBlockLanguage } from '../../../../../store/slices/sfc'
import { InputWithRef } from '../../../../_atoms/input'
import { Select, SelectContent, SelectItem, SelectTrigger } from '../../../../_atoms/select'
import { Modal, ModalContent, ModalTitle } from '../../../../_molecules/modal'
import { useToast } from '../../../[app]/toast/use-toast'
import { validatePouOrDataTypeName } from '../hooks/use-name-validation'

export const SFC_BLOCK_LABEL: Record<SfcBlockKind, string> = { action: 'Action Block', transition: 'Transition Block' }

const BLOCK_ICON = { action: SfcActionBlockIcon, transition: SfcTransitionBlockIcon }

// Every IEC language but SFC: a block of a chart is not itself a chart.
const LANGUAGES: readonly { value: SfcBlockLanguage; label: string; Icon: typeof STIcon }[] = [
  { value: 'ld', label: 'Ladder Diagram', Icon: LDIcon },
  { value: 'st', label: 'Structured Text', Icon: STIcon },
  { value: 'il', label: 'Instruction List', Icon: ILIcon },
  { value: 'fbd', label: 'Functional Block Diagram', Icon: FBDIcon },
]

const LABEL = 'flex-1 text-start font-caption text-xs font-normal text-neutral-1000 dark:text-neutral-300'
const TRIGGER =
  'flex h-[30px] w-full items-center justify-between gap-1 rounded-md border border-neutral-100 bg-white px-2 py-1 font-caption text-cp-sm font-medium text-neutral-850 outline-none dark:border-brand-medium-dark dark:bg-neutral-950 dark:text-neutral-300'
const CONTENT =
  'box z-[110] h-fit w-[--radix-select-trigger-width] overflow-hidden rounded-lg bg-white outline-none dark:bg-neutral-950'
const ITEM =
  'flex w-full cursor-pointer items-center px-2 py-[9px] outline-none hover:bg-neutral-100 focus:bg-neutral-100 dark:hover:bg-neutral-900 dark:focus:bg-neutral-900'
const ITEM_TEXT = 'flex items-center gap-2 font-caption text-cp-sm font-medium text-neutral-850 dark:text-neutral-300'
const NOTE = 'flex-1 text-start font-caption text-cp-xs font-normal opacity-65'

type SfcBlockFormProps = {
  kind: SfcBlockKind
  /** The SFC POU the block is created in; when absent the form asks for it. */
  pou?: string
  onCancel: () => void
  onCreated: () => void
}

/** Name, language and, when not given, the SFC POU of a new action block or transition block. */
export const SfcBlockForm = ({ kind, pou, onCancel, onCreated }: SfcBlockFormProps) => {
  const pous = useOpenPLCStore((state) => state.project.data.pous)
  const register = useOpenPLCStore((state) => state.sfcBlockActions.create)
  const createPou = useOpenPLCStore((state) => state.pouActions.create)
  const removeUserLibrary = useOpenPLCStore((state) => state.libraryActions.removeUserLibrary)
  const { toast } = useToast()
  const sfcPous = useMemo(
    () =>
      pous
        .filter((candidate) => candidate.body.language === 'sfc')
        .map((candidate) => candidate.name)
        .sort((a, b) => a.localeCompare(b)),
    [pous],
  )
  const [name, setName] = useState('')
  const [language, setLanguage] = useState('')
  const [owner, setOwner] = useState(pou ?? (sfcPous.length === 1 ? sfcPous[0] : ''))
  const [error, setError] = useState('')
  const label = SFC_BLOCK_LABEL[kind]

  const submit = (event: FormEvent) => {
    event.preventDefault()
    const trimmed = name.trim()
    const valid = validatePouOrDataTypeName(trimmed)
    if (valid !== true) return setError(valid)
    const chosen = LANGUAGES.find((candidate) => candidate.value === language)
    if (!chosen) return setError('Select a language')
    if (!owner) return setError('Select the SFC POU this block belongs to')
    // The body of a block is edited like a function block's (action) or a BOOL function's (transition).
    const created = createPou({
      type: kind === 'action' ? 'function-block' : 'function',
      name: trimmed,
      language: chosen.value,
    })
    if (!created.ok) return setError(created.message ?? `The ${label.toLowerCase()} could not be created.`)
    // A block belongs to its chart: it is not offered as a block to call from other POUs.
    removeUserLibrary(trimmed)
    register({ kind, name: trimmed, language: chosen.value, pou: owner })
    toast({ title: `${label} created`, description: `${trimmed} was added to ${owner}`, variant: 'default' })
    onCreated()
  }

  return (
    <form onSubmit={submit} className='flex h-fit w-full select-none flex-col gap-3' data-testid={`sfc-${kind}-form`}>
      <div className='flex w-full flex-col'>
        <label htmlFor={`sfc-${kind}-name`} className={LABEL}>
          Name:
        </label>
        <InputWithRef
          id={`sfc-${kind}-name`}
          type='text'
          autoFocus
          placeholder={kind === 'action' ? 'FillTank' : 'TankIsFull'}
          value={name}
          onChange={(event) => {
            setName(event.target.value)
            setError('')
          }}
          className='mb-1 mt-[6px] h-[30px] w-full rounded-md border border-neutral-100 bg-white px-2 py-2 text-cp-sm font-medium text-neutral-850 outline-none dark:border-brand-medium-dark dark:bg-neutral-950 dark:text-neutral-300'
        />
        {error && <span className={`${NOTE} text-red-500`}>* {error}</span>}
      </div>

      <div className='flex w-full flex-col gap-[6px]'>
        <span className={LABEL}>Language:</span>
        <Select
          value={language}
          onValueChange={(value) => {
            setLanguage(value)
            setError('')
          }}
        >
          <SelectTrigger
            withIndicator
            aria-label={`sfc-${kind}-language`}
            placeholder='Select a language'
            className={TRIGGER}
          />
          <SelectContent
            className={CONTENT}
            sideOffset={5}
            alignOffset={5}
            position='popper'
            align='center'
            side='bottom'
          >
            {LANGUAGES.map(({ value, label: text, Icon }) => (
              <SelectItem key={value} className={ITEM} value={value}>
                <span className={ITEM_TEXT}>
                  <Icon /> <span>{text}</span>
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {pou === undefined && (
        <div className='flex w-full flex-col gap-[6px]'>
          <span className={LABEL}>SFC POU:</span>
          <Select
            value={owner}
            onValueChange={(value) => {
              setOwner(value)
              setError('')
            }}
            disabled={sfcPous.length === 0}
          >
            <SelectTrigger
              withIndicator
              aria-label={`sfc-${kind}-pou`}
              placeholder={sfcPous.length === 0 ? 'No SFC POU in this project' : 'Select an SFC POU'}
              className={TRIGGER}
            />
            <SelectContent
              className={CONTENT}
              sideOffset={5}
              alignOffset={5}
              position='popper'
              align='center'
              side='bottom'
            >
              {sfcPous.map((candidate) => (
                <SelectItem key={candidate} className={ITEM} value={candidate}>
                  <span className={ITEM_TEXT}>{candidate}</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {sfcPous.length === 0 && (
            <span className={`${NOTE} text-neutral-1000 dark:text-neutral-300`}>
              ** Create a program or function block in SFC first
            </span>
          )}
        </div>
      )}

      <div className='flex w-full justify-between'>
        <button
          type='button'
          className='h-7 w-[88px] rounded-md bg-neutral-100 font-caption text-cp-sm font-medium !text-neutral-1000 hover:bg-neutral-200 dark:bg-white dark:hover:bg-neutral-100'
          onClick={onCancel}
        >
          Cancel
        </button>
        <button
          type='submit'
          disabled={pou === undefined && sfcPous.length === 0}
          className='h-7 w-[88px] rounded-md bg-brand font-caption text-cp-sm font-medium !text-white hover:bg-brand-medium-dark focus:bg-brand-medium disabled:cursor-not-allowed disabled:opacity-50'
        >
          Create
        </button>
      </div>
    </form>
  )
}

type SfcBlockCardProps = {
  kind: SfcBlockKind
  closeContainer: Dispatch<SetStateAction<boolean>>
}

/** The row of the create-element menu for an action block or a transition block, with its form beside it. */
export const SfcBlockCard = ({ kind, closeContainer }: SfcBlockCardProps) => {
  const [isOpen, setIsOpen] = useState(false)
  const Icon = BLOCK_ICON[kind]
  const target = `sfc-${kind}-block`
  return (
    <Popover.Root open={isOpen} onOpenChange={setIsOpen}>
      <Popover.Trigger
        onMouseEnter={() => setIsOpen(true)}
        id={`create-${target}-trigger`}
        data-testid={`create-${target}`}
        className='group rounded-md focus:bg-neutral-100 dark:focus:bg-neutral-900'
      >
        <div className='relative flex h-7 w-full cursor-pointer items-center justify-between gap-[6px] rounded-md px-[6px] py-[2px] hover:bg-neutral-100 group-aria-[expanded=true]:bg-neutral-100 group-data-[state=open]:bg-neutral-100 dark:hover:bg-neutral-900 dark:group-aria-[expanded=true]:bg-neutral-900 dark:group-data-[state=open]:bg-neutral-900'>
          <Icon size='sm' />
          <p className='my-[2px] flex-1 whitespace-nowrap text-start font-caption text-xs font-normal text-neutral-1000 dark:text-neutral-300'>
            {SFC_BLOCK_LABEL[kind]}
          </p>
          <ArrowIcon size='md' direction='right' />
        </div>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content sideOffset={14} alignOffset={-7} align='start' side='right'>
          <div className='box flex h-fit w-[225px] flex-col gap-3 rounded-lg bg-white px-3 pb-3 pt-2 dark:bg-neutral-950'>
            <div className='flex h-8 w-full flex-col items-center justify-between'>
              <div className='flex w-full select-none items-center gap-2'>
                <Icon size='sm' />
                <p className='my-[2px] flex-1 text-start font-caption text-xs font-normal text-neutral-1000 dark:text-neutral-300'>
                  {SFC_BLOCK_LABEL[kind]}
                </p>
              </div>
              <div className='h-[1px] w-full bg-neutral-200 dark:!bg-neutral-850' />
            </div>
            <SfcBlockForm
              kind={kind}
              onCancel={() => setIsOpen(false)}
              onCreated={() => {
                setIsOpen(false)
                closeContainer(false)
              }}
            />
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}

type SfcBlockDialogProps = {
  kind: SfcBlockKind
  pou: string
  onClose: () => void
}

/** The same form in a dialog, for a block added from the menu of its SFC POU. */
export const SfcBlockDialog = ({ kind, pou, onClose }: SfcBlockDialogProps) => (
  <Modal open onOpenChange={(open) => !open && onClose()}>
    <ModalContent className='h-fit w-[300px] px-6 py-4' data-testid='sfc-block-dialog'>
      <ModalTitle className='text-base font-medium text-neutral-950 dark:text-white'>
        {`New ${SFC_BLOCK_LABEL[kind]} of ${pou}`}
      </ModalTitle>
      <SfcBlockForm kind={kind} pou={pou} onCancel={onClose} onCreated={onClose} />
    </ModalContent>
  </Modal>
)
