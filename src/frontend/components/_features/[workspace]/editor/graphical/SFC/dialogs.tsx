import { type ReactNode, useState } from 'react'

import {
  SFC_IEC_QUALIFIERS,
  SFC_MAX_BRANCH_LINES,
  SFC_STEP_QUALIFIERS,
  SFC_TIMED_QUALIFIERS,
  type SfcAction,
  type SfcActionType,
  type SfcBranch,
  type SfcQualifier,
  type SfcStep,
  type SfcTransition,
  type SfcTransitionType,
} from '../../../../../../../middleware/shared/utils/sfc-layout/model'
import { GenericComboboxCell } from '../../../../../_atoms/generic-table-inputs/generic-combobox-cell'
import { Modal, ModalContent, ModalTitle } from '../../../../../_molecules/modal'

export const QUALIFIER_DESCRIPTION: Record<SfcQualifier, string> = {
  entry: 'Step entry',
  active: 'While active',
  exit: 'Step exit',
  N: 'Non-stored',
  R: 'Reset',
  S: 'Set (stored)',
  L: 'Time limited',
  D: 'Time delayed',
  P: 'Pulse',
  SD: 'Stored, delayed',
  DS: 'Delayed, stored',
  SL: 'Stored, limited',
}

const FIELD =
  'h-[30px] w-full rounded-md border border-neutral-300 bg-white px-2 font-caption text-cp-sm font-medium text-neutral-850 outline-none focus:border-brand dark:border-neutral-850 dark:bg-neutral-950 dark:text-neutral-300'
const HEADING = 'text-base font-medium text-neutral-950 dark:text-neutral-300'

type ShellProps = {
  title: string
  testId: string
  confirmDisabled?: boolean
  onClose: () => void
  onConfirm: () => void
  children: ReactNode
}

const DialogShell = ({ title, testId, confirmDisabled, onClose, onConfirm, children }: ShellProps) => (
  <Modal open onOpenChange={(open) => !open && onClose()}>
    <ModalContent className='h-fit w-[468px] select-none px-8 py-4' data-testid={testId}>
      <ModalTitle className='text-xl font-medium text-neutral-950 dark:text-white'>{title}</ModalTitle>
      <div className='flex flex-col gap-5'>
        {children}
        <div className='mt-2 flex h-8 w-full gap-6'>
          <button
            type='button'
            className='h-full w-full items-center rounded-lg bg-neutral-100 text-center font-medium text-neutral-1000 hover:bg-neutral-300 dark:bg-neutral-850 dark:text-neutral-100 dark:hover:bg-neutral-800'
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type='button'
            className='h-full w-full items-center rounded-lg bg-brand text-center font-medium text-white enabled:hover:bg-brand-medium-dark disabled:cursor-not-allowed disabled:opacity-50'
            disabled={confirmDisabled}
            onClick={onConfirm}
          >
            Confirm
          </button>
        </div>
      </div>
    </ModalContent>
  </Modal>
)

type ChoiceOption<T extends string> = { value: T; label: string; description: string }

type ChoiceProps<T extends string> = {
  name: string
  heading: string
  value: T
  options: readonly ChoiceOption<T>[]
  onChange: (value: T) => void
}

const Choice = <T extends string>({ name, heading, value, options, onChange }: ChoiceProps<T>) => (
  <div className='flex flex-col'>
    <span className={HEADING}>{heading}</span>
    <ul className='mt-2 flex flex-col gap-1 dark:text-neutral-300'>
      {options.map((option) => (
        <li
          key={option.value}
          className='flex cursor-pointer items-center gap-2 rounded-md p-1 hover:bg-slate-100 dark:hover:bg-neutral-900'
          onClick={() => onChange(option.value)}
        >
          <input
            type='radio'
            name={name}
            id={`${name}-${option.value}`}
            className='h-4 w-4 shrink-0 cursor-pointer appearance-none rounded-full border border-[#D1D5DB] ring-0 checked:border-[5px] checked:border-brand dark:border-neutral-850 dark:bg-neutral-300'
            checked={value === option.value}
            onChange={() => onChange(option.value)}
          />
          <label className='flex cursor-pointer flex-col text-xs font-normal' htmlFor={`${name}-${option.value}`}>
            <span className='font-medium'>{option.label}</span>
            <span className='text-neutral-600 dark:text-neutral-400'>{option.description}</span>
          </label>
        </li>
      ))}
    </ul>
  </div>
)

const PICKER_TRIGGER =
  'flex h-[30px] w-full items-center justify-between gap-1 rounded-md border border-neutral-300 bg-white px-2 font-mono text-cp-sm font-medium text-neutral-850 outline-none dark:border-neutral-850 dark:bg-neutral-950 dark:text-neutral-300'

type NamePickerProps = {
  testId: string
  value: string
  names: readonly string[]
  placeholder: string
  emptyMessage: string
  customValueLabel: string
  onChange: (value: string) => void
}

/** A dropdown with a filter field, as on the Location cell of a variable; a name that is not listed can be typed in. */
const NamePicker = ({
  testId,
  value,
  names,
  placeholder,
  emptyMessage,
  customValueLabel,
  onChange,
}: NamePickerProps) => (
  <div data-testid={testId} className='font-caption text-xs text-neutral-850 dark:text-neutral-300'>
    <GenericComboboxCell
      value={value}
      onValueChange={onChange}
      selectValues={names.map((name) => ({ id: name, value: name }))}
      openOnSelectedOption
      canAddACustomOption
      showClearOption={false}
      showChevron
      placeholder={placeholder}
      emptyMessage={emptyMessage}
      customValueLabel={customValueLabel}
      triggerClassName={PICKER_TRIGGER}
    />
  </div>
)

const Field = ({ label, children }: { label: string; children: ReactNode }) => (
  <label className='flex flex-col gap-2'>
    <span className={HEADING}>{label}</span>
    {children}
  </label>
)

const ACTION_TYPES: readonly ChoiceOption<SfcActionType>[] = [
  { value: 'variable', label: 'Variable', description: 'A Boolean variable driven by the qualifier.' },
  { value: 'inline', label: 'Inline', description: 'A short Structured Text snippet written on the action.' },
  {
    value: 'block',
    label: 'Action block',
    description: 'A named action block, written in any IEC language except SFC.',
  },
]
const ACTION_TEXT_LABEL: Record<SfcActionType, string> = {
  variable: 'Variable',
  inline: 'Code',
  block: 'Action block',
}

type ActionDialogProps = {
  step: SfcStep
  action: SfcAction
  /** Names offered for a variable action. */
  variables: readonly string[]
  /** Names offered for an action block. */
  actionBlocks: readonly string[]
  onClose: () => void
  onConfirm: (change: Pick<SfcAction, 'type' | 'text' | 'qualifier' | 'time'>) => void
}

export const SfcActionDialog = ({ step, action, variables, actionBlocks, onClose, onConfirm }: ActionDialogProps) => {
  const [type, setType] = useState(action.type)
  const [text, setText] = useState(action.text)
  const [qualifier, setQualifier] = useState(action.qualifier)
  const [time, setTime] = useState(action.time)
  const timed = SFC_TIMED_QUALIFIERS.includes(qualifier)
  const qualifiers: readonly SfcQualifier[] = [...SFC_IEC_QUALIFIERS, ...SFC_STEP_QUALIFIERS]

  return (
    <DialogShell
      title={`Edit Action of ${step.name}`}
      testId='sfc-action-dialog'
      onClose={onClose}
      onConfirm={() => onConfirm({ type, text: text.trim(), qualifier, time: timed ? time.trim() : '' })}
    >
      <Choice
        name='sfc-action-type'
        heading='Type'
        value={type}
        options={ACTION_TYPES}
        onChange={(next) => {
          if (next !== type) setText(next === action.type ? action.text : '')
          setType(next)
        }}
      />
      <div className='flex flex-col gap-2'>
        <span className={HEADING}>{ACTION_TEXT_LABEL[type]}</span>
        {type === 'inline' && (
          <input
            className={`${FIELD} font-mono`}
            spellCheck={false}
            autoFocus
            placeholder='Count := Count + 1;'
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
        )}
        {type === 'variable' && (
          <NamePicker
            testId='sfc-variable-picker'
            value={text}
            names={variables}
            placeholder='Search variables...'
            emptyMessage='No variables found'
            customValueLabel='Use this name'
            onChange={setText}
          />
        )}
        {type === 'block' && (
          <NamePicker
            testId='sfc-action-block-picker'
            value={text}
            names={actionBlocks}
            placeholder='Search action blocks...'
            emptyMessage='No action blocks in this project'
            customValueLabel='Use this name'
            onChange={setText}
          />
        )}
      </div>
      <div className='flex gap-6'>
        <Field label='Qualifier'>
          <select
            className={FIELD}
            value={qualifier}
            onChange={(event) => {
              const next = qualifiers.find((candidate) => candidate === event.target.value)
              if (next) setQualifier(next)
            }}
          >
            {qualifiers.map((candidate) => (
              <option key={candidate} value={candidate}>
                {`${candidate} - ${QUALIFIER_DESCRIPTION[candidate]}`}
              </option>
            ))}
          </select>
        </Field>
        {timed && (
          <Field label='Time'>
            <input
              className={`${FIELD} font-mono`}
              spellCheck={false}
              placeholder='T#1s'
              value={time}
              onChange={(event) => setTime(event.target.value)}
            />
          </Field>
        )}
      </div>
    </DialogShell>
  )
}

const TRANSITION_TYPES: readonly ChoiceOption<SfcTransitionType>[] = [
  { value: 'inline', label: 'Inline', description: 'A Boolean expression written on the transition.' },
  {
    value: 'block',
    label: 'Transition block',
    description: 'A named transition block that returns the condition, written in any IEC language except SFC.',
  },
]

type TransitionDialogProps = {
  transition: SfcTransition
  /** Names offered for a transition block. */
  transitionBlocks: readonly string[]
  onClose: () => void
  onConfirm: (change: Pick<SfcTransition, 'type' | 'condition'>) => void
}

export const SfcTransitionDialog = ({ transition, transitionBlocks, onClose, onConfirm }: TransitionDialogProps) => {
  const [type, setType] = useState(transition.type)
  const [condition, setCondition] = useState(transition.condition)
  return (
    <DialogShell
      title='Edit Transition'
      testId='sfc-transition-dialog'
      onClose={onClose}
      onConfirm={() => onConfirm({ type, condition: condition.trim() })}
    >
      <Choice
        name='sfc-transition-type'
        heading='Type'
        value={type}
        options={TRANSITION_TYPES}
        onChange={(next) => {
          if (next !== type) setCondition(next === transition.type ? transition.condition : '')
          setType(next)
        }}
      />
      <div className='flex flex-col gap-2'>
        <span className={HEADING}>{type === 'inline' ? 'Condition' : 'Transition block'}</span>
        {type === 'inline' ? (
          <input
            className={`${FIELD} font-mono`}
            spellCheck={false}
            autoFocus
            placeholder='Level > 80 AND NOT Fault'
            value={condition}
            onChange={(event) => setCondition(event.target.value)}
          />
        ) : (
          <NamePicker
            testId='sfc-transition-block-picker'
            value={condition}
            names={transitionBlocks}
            placeholder='Search transition blocks...'
            emptyMessage='No transition blocks in this project'
            customValueLabel='Use this name'
            onChange={setCondition}
          />
        )}
      </div>
    </DialogShell>
  )
}

const BRANCH_MODES: readonly ChoiceOption<SfcBranch['mode']>[] = [
  {
    value: 'alternative',
    label: 'Alternative',
    description: 'One of the branches runs: the first whose transition is true.',
  },
  { value: 'parallel', label: 'Parallel', description: 'All branches run at the same time.' },
]

type BranchDialogProps = {
  branch: SfcBranch
  onClose: () => void
  onConfirm: (change: { mode: SfcBranch['mode']; lines: number }) => void
}

export const SfcBranchDialog = ({ branch, onClose, onConfirm }: BranchDialogProps) => {
  const [mode, setMode] = useState(branch.mode)
  const [lines, setLines] = useState(String(branch.lines.length))
  const count = Number(lines)
  const valid = Number.isInteger(count) && count >= 2 && count <= SFC_MAX_BRANCH_LINES
  return (
    <DialogShell
      title='Edit Branch'
      testId='sfc-branch-dialog'
      confirmDisabled={!valid}
      onClose={onClose}
      onConfirm={() => onConfirm({ mode, lines: count })}
    >
      <Choice name='sfc-branch-mode' heading='Type' value={mode} options={BRANCH_MODES} onChange={setMode} />
      <Field label='Number of branches'>
        <input
          className={FIELD}
          type='number'
          min={2}
          max={SFC_MAX_BRANCH_LINES}
          autoFocus
          value={lines}
          onChange={(event) => setLines(event.target.value)}
        />
      </Field>
    </DialogShell>
  )
}

type StepDialogProps = {
  step: SfcStep
  onClose: () => void
  onConfirm: (change: Pick<SfcStep, 'initial'>) => void
}

export const SfcStepDialog = ({ step, onClose, onConfirm }: StepDialogProps) => {
  const [initial, setInitial] = useState(step.initial)
  return (
    <DialogShell
      title={`Edit Step ${step.name}`}
      testId='sfc-step-dialog'
      onClose={onClose}
      onConfirm={() => onConfirm({ initial })}
    >
      <label className='flex cursor-pointer items-center gap-2 text-xs font-medium text-neutral-950 dark:text-neutral-300'>
        <input
          type='checkbox'
          checked={initial}
          disabled={step.initial}
          onChange={(event) => setInitial(event.target.checked)}
        />
        Initial step
      </label>
    </DialogShell>
  )
}
