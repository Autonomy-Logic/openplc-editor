import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { Pencil1Icon, TrashIcon } from '@radix-ui/react-icons'
import type { ModbusIOGroup, ModbusIOPoint } from '@root/middleware/shared/ports/types'
import { useRuntime } from '@root/middleware/shared/providers/platform-context'
import {
  firstBoardRtuPort,
  type ModbusMasterTransport,
  resolveReconnect,
  resolveRtuServerUart,
} from '@root/middleware/shared/utils/modbus-master-profile'
import { Download, Upload } from 'lucide-react'
import { ChangeEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { v4 as uuidv4 } from 'uuid'

import { ArrowIcon } from '../../../../../../assets/icons/interface/Arrow'
import { PlusIcon } from '../../../../../../assets/icons/interface/Plus'
import { useIsEditingLocked } from '../../../../../../hooks/use-editing-lock'
import { useModbusMasterProfile } from '../../../../../../hooks/use-modbus-master-profile'
import { useOpenPLCStore } from '../../../../../../store'
import { cn } from '../../../../../../utils/cn'
import { getErrorMessage } from '../../../../../../utils/get-error-message'
import {
  formatIOGroupAddressRange,
  IO_GROUP_ERROR_HANDLING_OPTIONS,
  IO_GROUP_FUNCTION_CODE_OPTIONS,
  IO_GROUP_NAME_MAX_LENGTH,
  isReadFunctionCode,
  isSingleElementFunctionCode,
  MAX_IO_GROUP_LENGTH_BY_FC,
  validateIOGroupLength,
} from '../../../../../../utils/modbus/io-group'
import {
  buildIOGroupExportFileName,
  decodeIOGroupFile,
  IO_GROUP_IMPORT_MAX_FILE_BYTES,
  type IOGroupDraft,
  type IOGroupTransferFormat,
  parseIOGroupsFile,
  serializeIOGroupsToCsv,
  serializeIOGroupsToJson,
} from '../../../../../../utils/modbus/io-group-transfer'
import { Checkbox } from '../../../../../_atoms/checkbox'
import { GenericComboboxCell } from '../../../../../_atoms/generic-table-inputs/generic-combobox-cell'
import { InputWithRef } from '../../../../../_atoms/input'
import { Label } from '../../../../../_atoms/label'
import { Select, SelectContent, SelectItem, SelectTrigger } from '../../../../../_atoms/select'
import TableActions from '../../../../../_atoms/table-actions'
import { TooltipProvider } from '../../../../../_atoms/tooltip'
import { TruncatedText } from '../../../../../_atoms/truncated-text'
import { EditingLockBoundary } from '../../../../../_molecules/editing-lock-boundary'
import { Modal, ModalContent, ModalFooter, ModalHeader, ModalTitle } from '../../../../../_molecules/modal'
import { toast } from '../../../../[app]/toast/use-toast'
import { BoardScreenLink } from '../_shared/board-screen-link'
import { useOpenVppScreen } from '../_shared/use-open-vpp-screen'
import { ImportIOGroupsModal, type IOGroupImportMode, type IOGroupImportPreview } from './import-io-groups-modal'

const FUNCTION_CODE_OPTIONS = IO_GROUP_FUNCTION_CODE_OPTIONS
const ERROR_HANDLING_OPTIONS = IO_GROUP_ERROR_HANDLING_OPTIONS

// Modbus transport type options
const TRANSPORT_OPTIONS: { value: ModbusMasterTransport; label: string }[] = [
  { value: 'tcp', label: 'TCP/IP' },
  { value: 'rtu', label: 'RTU (Serial)' },
]

/** Label of a stored transport the target does not offer, shown as a disabled option. */
const unavailableTransportLabel = (label: string): string => `${label} (not available on this target)`

/** Inline help below the Reconnect checkbox. */
const RECONNECT_HELP =
  'When unchecked, the device is given up after a failed first connection or a lost connection, including a brief network fault or a reset sent by another host, and is not contacted again until Stop then Start or a reset of the controller. Check Reconnect for production devices: the master then retries after 2 s, growing x1.5 up to 30 s.'

/** Inline help below the timeout on a baremetal board. */
const BAREMETAL_TIMEOUT_HELP = 'On a microcontroller, each connection attempt can hold the scan for up to this time.'

/** Reason shown beside a disabled board settings link. */
const noBoardPage = (what: 'network' | 'serial'): string => `This board's package has no ${what} settings page.`

const HINT_STYLES = 'font-caption text-xs text-neutral-500 dark:text-neutral-400'

/** Serial port an RTU device gets off baremetal, where a board uses its first spare UART. Persisted
 *  when none is stored, since a device without a port is dropped from the master config. */
const DEFAULT_SERIAL_PORT = '/dev/ttyUSB0'

// RTU configuration options
const BAUD_RATE_OPTIONS = [
  { value: '9600', label: '9600' },
  { value: '19200', label: '19200' },
  { value: '38400', label: '38400' },
  { value: '57600', label: '57600' },
  { value: '115200', label: '115200' },
]

const PARITY_OPTIONS = [
  { value: 'N', label: 'None' },
  { value: 'E', label: 'Even' },
  { value: 'O', label: 'Odd' },
]

const STOP_BITS_OPTIONS = [
  { value: '1', label: '1' },
  { value: '2', label: '2' },
]

const DATA_BITS_OPTIONS = [
  { value: '7', label: '7' },
  { value: '8', label: '8' },
]

// Slave ID validation ranges per transport type
const SLAVE_ID_TCP_MIN = 0
const SLAVE_ID_TCP_MAX = 255
const SLAVE_ID_RTU_MIN = 1
const SLAVE_ID_RTU_MAX = 247

type SerialPortOption = {
  value: string
  label: string
}

type SerialPortComboboxProps = {
  value: string
  onValueChange: (value: string) => void
  options: SerialPortOption[]
  isLoading?: boolean
  placeholder?: string
  /** Accept a typed device path besides the listed ports. */
  allowCustom?: boolean
  emptyMessage?: string
}

// Field-style trigger (bordered, chevron) matching the other RTU config fields.
const SERIAL_PORT_TRIGGER_CLASS =
  'flex h-[30px] w-full max-w-[200px] items-center justify-between gap-1 rounded-md border border-neutral-300 bg-white px-2 py-1 font-caption text-xs font-normal text-neutral-700 outline-none data-[state=open]:border-brand-medium-dark dark:border-neutral-850 dark:bg-neutral-950 dark:text-neutral-100'

/**
 * Serial-port picker for RTU devices.
 *
 * A thin wrapper over the shared GenericComboboxCell — the single combobox in the
 * app. The listed ports are filterable, case-insensitive; with `allowCustom` the
 * user can also type a device path that propagates verbatim through
 * onValueChange to the device config.
 */
const SerialPortCombobox = ({
  value,
  onValueChange,
  options,
  isLoading = false,
  placeholder = '/dev/ttyUSB0',
  allowCustom = true,
  emptyMessage = 'No ports available. Type a custom value.',
}: SerialPortComboboxProps) => {
  // Map runtime ports to options. The device path is the value that propagates;
  // the human description (when distinct) is appended to the visible label.
  const selectValues = useMemo(
    () =>
      isLoading
        ? []
        : options.map((opt) => ({
            id: opt.value,
            value: opt.value,
            label: opt.label && opt.label !== opt.value ? `${opt.value} — ${opt.label}` : opt.value,
          })),
    [options, isLoading],
  )

  return (
    <GenericComboboxCell
      value={value}
      onValueChange={onValueChange}
      selectValues={selectValues}
      displayLabel={value || placeholder}
      canAddACustomOption={allowCustom}
      showClearOption={false}
      showChevron
      triggerClassName={SERIAL_PORT_TRIGGER_CLASS}
      placeholder={placeholder}
      customValueLabel='Use custom port'
      emptyMessage={isLoading ? 'Loading ports...' : emptyMessage}
    />
  )
}

const IO_GROUP_FILE_MIME_TYPES: Record<IOGroupTransferFormat, string> = {
  csv: 'text/csv;charset=utf-8',
  json: 'application/json;charset=utf-8',
}

/** Same anchor-download approach as the console log and address-map exports. */
const downloadTextFile = (fileName: string, content: string, mimeType: string) => {
  const url = URL.createObjectURL(new Blob([content], { type: mimeType }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

// Toolbar buttons beside the "+": text + icon, like the console's toolbar.
const TOOLBAR_BUTTON_CLASS =
  'flex h-7 select-none items-center gap-1 rounded-md px-2 font-caption text-xs font-medium text-neutral-700 outline-none transition-colors hover:bg-neutral-100 focus-visible:ring-1 focus-visible:ring-brand disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent dark:text-neutral-300 dark:hover:bg-neutral-800 dark:disabled:hover:bg-transparent'

const getFunctionCodeLabel = (fc: string): string => {
  const option = FUNCTION_CODE_OPTIONS.find((o) => o.value === fc)
  return option ? option.label : `FC ${fc}`
}

type IOGroupModalProps = {
  isOpen: boolean
  onClose: () => void
  onSubmit: (data: {
    name: string
    functionCode: '1' | '2' | '3' | '4' | '5' | '6' | '15' | '16'
    cycleTime: number
    offset: string
    length: number
    errorHandling: 'keep-last-value' | 'set-to-zero'
  }) => void
  editingGroup?: ModbusIOGroup | null
  /** Names of the device's other groups; a new name must differ from all of them, ignoring case. */
  otherGroupNames: string[]
}

const IOGroupModal = ({ isOpen, onClose, onSubmit, editingGroup, otherGroupNames }: IOGroupModalProps) => {
  const [name, setName] = useState('')
  const [functionCode, setFunctionCode] = useState<'1' | '2' | '3' | '4' | '5' | '6' | '15' | '16'>('3')
  const [cycleTime, setCycleTime] = useState('100')
  const [offset, setOffset] = useState('0')
  const [length, setLength] = useState('1')
  const [errorHandling, setErrorHandling] = useState<'keep-last-value' | 'set-to-zero'>('keep-last-value')

  // FC 5 (Write Single Coil) and FC 6 (Write Single Register) are single-element operations
  const isSingleElementOperation = isSingleElementFunctionCode(functionCode)
  const lengthValidation = validateIOGroupLength(functionCode, length)

  useEffect(() => {
    if (editingGroup) {
      setName(editingGroup.name)
      setFunctionCode(editingGroup.functionCode)
      setCycleTime(editingGroup.cycleTime.toString())
      setOffset(editingGroup.offset)
      // For single-element operations, length is always 1
      setLength(isSingleElementFunctionCode(editingGroup.functionCode) ? '1' : editingGroup.length.toString())
      setErrorHandling(editingGroup.errorHandling)
    } else {
      setName('')
      setFunctionCode('3')
      setCycleTime('100')
      setOffset('0')
      setLength('1')
      setErrorHandling('keep-last-value')
    }
  }, [editingGroup, isOpen])

  // When function code changes, enforce length=1 for single-element operations
  useEffect(() => {
    if (isSingleElementOperation) {
      setLength('1')
    }
  }, [functionCode, isSingleElementOperation])

  const handleFunctionCodeChange = (next: typeof functionCode) => {
    // Error handling hidden on a write group must not resurface when it becomes a read group.
    if (!isReadFunctionCode(functionCode) && isReadFunctionCode(next)) setErrorHandling('keep-last-value')
    setFunctionCode(next)
  }

  const nameTaken = otherGroupNames.some((other) => other.toLowerCase() === name.trim().toLowerCase())
  const nameOk = name.trim() !== '' && name.trim().length <= IO_GROUP_NAME_MAX_LENGTH && !nameTaken

  const handleSubmit = () => {
    if (!nameOk || !lengthValidation.ok) return
    onSubmit({
      name: name.trim(),
      functionCode,
      cycleTime: parseInt(cycleTime, 10) || 100,
      offset,
      length: lengthValidation.length,
      errorHandling,
    })
    setName('')
    setFunctionCode('3')
    setCycleTime('100')
    setOffset('0')
    setLength('1')
    setErrorHandling('keep-last-value')
    onClose()
  }

  const inputStyles =
    'h-[30px] w-full rounded-md border border-neutral-300 bg-white px-2 py-1 font-caption text-cp-sm font-medium text-neutral-850 outline-none focus:border-brand-medium-dark dark:border-neutral-850 dark:bg-neutral-950 dark:text-neutral-300'

  return (
    <Modal open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <ModalContent className='w-[450px]' onClose={onClose}>
        <ModalHeader>
          <ModalTitle>{editingGroup ? 'Edit IO Group' : 'New IO Group'}</ModalTitle>
        </ModalHeader>
        <div className='flex flex-col gap-3 py-2'>
          <div className='flex items-center gap-2'>
            <Label className='w-28 whitespace-nowrap text-xs text-neutral-950 dark:text-white'>Name</Label>
            <InputWithRef
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder='IO Group Name'
              data-testid='io-group-name-input'
              maxLength={IO_GROUP_NAME_MAX_LENGTH}
              className={inputStyles}
            />
          </div>
          {nameTaken && (
            <p
              data-testid='io-group-name-error'
              className='pl-[120px] font-caption text-xs text-red-600 dark:text-red-400'
            >
              An IO group named "{name.trim()}" already exists on this device.
            </p>
          )}
          <div className='flex items-center gap-2'>
            <Label className='w-28 whitespace-nowrap text-xs text-neutral-950 dark:text-white'>Function Code</Label>
            <Select value={functionCode} onValueChange={(v) => handleFunctionCodeChange(v as typeof functionCode)}>
              <SelectTrigger
                withIndicator
                placeholder='Select function code'
                className='flex h-[30px] w-full items-center justify-between gap-1 rounded-md border border-neutral-300 bg-white px-2 py-1 font-caption text-cp-sm font-medium text-neutral-850 outline-none data-[state=open]:border-brand-medium-dark dark:border-neutral-850 dark:bg-neutral-950 dark:text-neutral-300'
              />
              <SelectContent className='h-fit max-h-[200px] w-[--radix-select-trigger-width] overflow-y-auto rounded-lg border border-neutral-300 bg-white outline-none drop-shadow-lg dark:border-brand-medium-dark dark:bg-neutral-950'>
                {FUNCTION_CODE_OPTIONS.map((option) => (
                  <SelectItem
                    key={option.value}
                    value={option.value}
                    className={cn(
                      'data-[state=checked]:[&:not(:hover)]:bg-neutral-100 data-[state=checked]:dark:[&:not(:hover)]:bg-neutral-900',
                      'flex w-full cursor-pointer items-center justify-start px-2 py-1 outline-none hover:bg-neutral-100 dark:hover:bg-neutral-800',
                    )}
                  >
                    <span className='text-start font-caption text-xs font-normal text-neutral-700 dark:text-neutral-100'>
                      {option.label}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className='flex items-center gap-2'>
            <Label className='w-28 whitespace-nowrap text-xs text-neutral-950 dark:text-white'>Cycle Time (ms)</Label>
            <InputWithRef
              type='number'
              value={cycleTime}
              onChange={(e) => setCycleTime(e.target.value)}
              placeholder='100'
              className={inputStyles}
            />
          </div>
          <div className='flex items-center gap-2'>
            <Label className='w-28 whitespace-nowrap text-xs text-neutral-950 dark:text-white'>Offset</Label>
            <InputWithRef
              value={offset}
              onChange={(e) => setOffset(e.target.value)}
              placeholder='0'
              className={inputStyles}
            />
          </div>
          <div className='flex flex-col gap-1'>
            <div className='flex items-center gap-2'>
              <Label className='w-28 whitespace-nowrap text-xs text-neutral-950 dark:text-white'>Length</Label>
              <InputWithRef
                type='number'
                value={length}
                onChange={(e) => {
                  if (!isSingleElementOperation) setLength(e.target.value)
                }}
                placeholder='1'
                min='1'
                max={MAX_IO_GROUP_LENGTH_BY_FC[functionCode]}
                readOnly={isSingleElementOperation}
                aria-describedby='io-group-length-hint'
                aria-invalid={!lengthValidation.ok}
                className={cn(
                  inputStyles,
                  isSingleElementOperation && 'cursor-not-allowed opacity-50',
                  !lengthValidation.ok && 'border-red-500 focus:border-red-500 dark:border-red-500',
                )}
              />
            </div>
            {/* A permanently locked control deserves an always-visible reason,
                so this is inline text rather than a hover tooltip (which would
                also mean a Radix portal nested inside the modal's portal). */}
            {(isSingleElementOperation || !lengthValidation.ok) && (
              <p
                id='io-group-length-hint'
                className={cn(
                  'pl-[7.5rem] font-caption text-xs',
                  lengthValidation.ok ? 'text-neutral-500 dark:text-neutral-400' : 'text-red-500',
                )}
              >
                {lengthValidation.ok
                  ? 'FC 5 (Write Single Coil) and FC 6 (Write Single Register) address exactly one element, so length is fixed at 1. Use FC 15 or FC 16 to write multiple.'
                  : lengthValidation.message}
              </p>
            )}
          </div>
          {isReadFunctionCode(functionCode) && (
            <div className='flex items-center gap-2'>
              <Label className='w-28 whitespace-nowrap text-xs text-neutral-950 dark:text-white'>Error Handling</Label>
              <Select value={errorHandling} onValueChange={(v) => setErrorHandling(v as typeof errorHandling)}>
                <SelectTrigger
                  withIndicator
                  placeholder='Select error handling'
                  className='flex h-[30px] w-full items-center justify-between gap-1 rounded-md border border-neutral-300 bg-white px-2 py-1 font-caption text-cp-sm font-medium text-neutral-850 outline-none data-[state=open]:border-brand-medium-dark dark:border-neutral-850 dark:bg-neutral-950 dark:text-neutral-300'
                />
                <SelectContent className='h-fit w-[--radix-select-trigger-width] overflow-y-auto rounded-lg border border-neutral-300 bg-white outline-none drop-shadow-lg dark:border-brand-medium-dark dark:bg-neutral-950'>
                  {ERROR_HANDLING_OPTIONS.map((option) => (
                    <SelectItem
                      key={option.value}
                      value={option.value}
                      className={cn(
                        'data-[state=checked]:[&:not(:hover)]:bg-neutral-100 data-[state=checked]:dark:[&:not(:hover)]:bg-neutral-900',
                        'flex w-full cursor-pointer items-center justify-start px-2 py-1 outline-none hover:bg-neutral-100 dark:hover:bg-neutral-800',
                      )}
                    >
                      <span className='text-start font-caption text-xs font-normal text-neutral-700 dark:text-neutral-100'>
                        {option.label}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
        </div>
        <ModalFooter className='flex justify-end gap-2 pt-2'>
          <button
            onClick={onClose}
            className='rounded-md border border-neutral-300 bg-white px-4 py-2 text-sm font-medium text-neutral-700 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800'
          >
            Cancel
          </button>
          <button
            onClick={handleSubmit}
            disabled={!nameOk || !lengthValidation.ok}
            className='rounded-md bg-brand px-4 py-2 text-sm font-medium text-white hover:bg-brand-medium-dark disabled:cursor-not-allowed disabled:opacity-50'
          >
            {editingGroup ? 'Save' : 'Create'}
          </button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  )
}

type IOGroupRowProps = {
  ioGroup: ModbusIOGroup
  isExpanded: boolean
  onToggleExpand: () => void
  onEdit: () => void
  onDelete: () => void
  onUpdateAlias: (ioPointId: string, alias: string) => void
}

const IOGroupRow = ({ ioGroup, isExpanded, onToggleExpand, onEdit, onDelete, onUpdateAlias }: IOGroupRowProps) => {
  const isEditingLocked = useIsEditingLocked()
  const firstIOPoint = ioGroup.ioPoints?.[0]
  const groupType = firstIOPoint?.type || '-'
  // The full span, not just the first point: this is what makes a size change
  // — and the project-wide address recompaction it triggers — readable without
  // expanding the group.
  const groupAddress = formatIOGroupAddressRange(ioGroup.ioPoints ?? [])
  const groupOffset = ioGroup.offset

  return (
    <>
      <tr className='border-b border-neutral-200 dark:border-neutral-800'>
        <td className='px-2 py-2'>
          <button
            onClick={onToggleExpand}
            data-testid={`io-group-expand-${ioGroup.id}`}
            className='flex items-center justify-center'
          >
            <ArrowIcon
              direction='right'
              className={cn('h-4 w-4 stroke-brand-light transition-all', isExpanded && 'rotate-270 stroke-brand')}
            />
          </button>
        </td>
        <td className='px-2 py-2 text-sm font-medium text-neutral-950 dark:text-neutral-100'>
          <TruncatedText text={ioGroup.name} testId={`io-group-name-${ioGroup.id}`} />
        </td>
        <td className='px-2 py-2 text-sm text-neutral-700 dark:text-neutral-300'>
          <TruncatedText text={groupType} />
        </td>
        <td className='px-2 py-2 text-sm text-neutral-700 dark:text-neutral-300'>
          <TruncatedText text={groupAddress} />
        </td>
        <td className='px-2 py-2 text-sm text-neutral-700 dark:text-neutral-300'>{groupOffset}</td>
        <td className='px-2 py-2 text-sm text-neutral-700 dark:text-neutral-300'>{ioGroup.length}</td>
        <td className='px-2 py-2 text-sm text-neutral-700 dark:text-neutral-300'>
          <TruncatedText text={getFunctionCodeLabel(ioGroup.functionCode)} />
        </td>
        <td className='px-2 py-2 text-sm text-neutral-700 dark:text-neutral-300'>-</td>
        <td className='px-2 py-2'>
          <div className='flex justify-end gap-2'>
            <button
              type='button'
              onClick={onEdit}
              disabled={isEditingLocked}
              className='rounded p-1 text-neutral-500 hover:bg-neutral-100 hover:text-neutral-700 disabled:cursor-not-allowed disabled:opacity-50 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-200'
              title='Edit'
              aria-label={`Edit ${ioGroup.name}`}
            >
              <Pencil1Icon className='h-4 w-4' />
            </button>
            <button
              type='button'
              onClick={onDelete}
              disabled={isEditingLocked}
              className='rounded p-1 text-neutral-500 hover:bg-red-100 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-50 dark:text-neutral-400 dark:hover:bg-red-900/30 dark:hover:text-red-400'
              title='Delete'
              aria-label={`Delete ${ioGroup.name}`}
            >
              <TrashIcon className='h-4 w-4' />
            </button>
          </div>
        </td>
      </tr>
      {isExpanded &&
        (ioGroup.ioPoints ?? []).map((ioPoint: ModbusIOPoint, index: number) => (
          <IOPointRow
            key={ioPoint.id}
            ioPoint={ioPoint}
            offset={parseInt(groupOffset, 10) + index}
            onUpdateAlias={(alias) => onUpdateAlias(ioPoint.id, alias)}
          />
        ))}
    </>
  )
}

type IOPointRowProps = {
  ioPoint: ModbusIOPoint
  offset: number
  onUpdateAlias: (alias: string) => void
}

const IOPointRow = ({ ioPoint, offset, onUpdateAlias }: IOPointRowProps) => {
  const isEditingLocked = useIsEditingLocked()
  const [alias, setAlias] = useState(ioPoint.alias || '')

  const handleBlur = () => {
    if (alias !== ioPoint.alias) {
      onUpdateAlias(alias)
    }
  }

  return (
    <tr className='border-b border-neutral-100 bg-neutral-50 dark:border-neutral-900 dark:bg-neutral-900/50'>
      <td className='px-2 py-1'></td>
      <td className='px-2 py-1 pl-6 text-xs text-neutral-600 dark:text-neutral-400'>
        <TruncatedText text={ioPoint.name} testId={`io-point-name-${ioPoint.id}`} />
      </td>
      <td className='px-2 py-1 text-xs text-neutral-600 dark:text-neutral-400'>
        <TruncatedText text={ioPoint.type} />
      </td>
      <td className='px-2 py-1 text-xs text-neutral-600 dark:text-neutral-400'>
        <TruncatedText text={ioPoint.iecLocation} />
      </td>
      <td className='px-2 py-1 text-xs text-neutral-600 dark:text-neutral-400'>{offset}</td>
      {/* A single point has no length of its own — keeps the columns aligned. */}
      <td className='px-2 py-1'></td>
      <td className='px-2 py-1 text-xs text-neutral-600 dark:text-neutral-400'>-</td>
      <td className='px-2 py-1'>
        <InputWithRef
          value={alias}
          onChange={(e) => setAlias(e.target.value)}
          onBlur={handleBlur}
          disabled={isEditingLocked}
          placeholder='Alias'
          className='h-6 w-full rounded border border-neutral-200 bg-white px-1 text-xs text-neutral-700 outline-none focus:border-brand dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300'
        />
      </td>
      <td className='px-2 py-1'></td>
    </tr>
  )
}

const RemoteDeviceEditor = () => {
  const { editor, project, projectActions, sharedWorkspaceActions, runtimeConnection, consoleActions } =
    useOpenPLCStore()
  const runtime = useRuntime()
  const isEditingLocked = useIsEditingLocked()
  const profile = useModbusMasterProfile()
  const deviceBoard = useOpenPLCStore((s) => s.deviceDefinitions.configuration.deviceBoard)
  const board = useOpenPLCStore((s) => s.deviceAvailableOptions.availableBoards.get(deviceBoard))
  const openVppScreen = useOpenVppScreen()
  const reconnectId = useId()
  const reconnectHelpId = useId()
  const timeoutHelpId = useId()

  const deviceName = editor.type === 'plc-remote-device' ? editor.meta.name : ''
  const protocol = editor.type === 'plc-remote-device' ? editor.meta.protocol : ''

  const remoteDevice = useMemo(() => {
    return project.data.remoteDevices?.find((d) => d.name === deviceName)
  }, [project.data.remoteDevices, deviceName])

  // Runtime connection state
  const { connectionStatus, jwtToken } = runtimeConnection
  const isConnectedToRuntime = connectionStatus === 'connected' && jwtToken !== null

  const isBaremetal = profile.showBoardLinks
  const boardRtuPorts = profile.rtuPorts.source === 'board' ? profile.rtuPorts.ports : null
  const rtuServerUart = resolveRtuServerUart(project.data.servers, board)
  const defaultSerialPort = boardRtuPorts ? (firstBoardRtuPort(profile, rtuServerUart) ?? '') : DEFAULT_SERIAL_PORT
  const transportOptions = TRANSPORT_OPTIONS.filter((option) => profile.transports.includes(option.value))
  const boardSerialPortOptions = useMemo<SerialPortOption[]>(
    () => (boardRtuPorts ?? []).map((boardPort) => ({ value: boardPort, label: boardPort })),
    [boardRtuPorts],
  )
  const reconnect = remoteDevice?.modbusTcpConfig ? resolveReconnect(remoteDevice.modbusTcpConfig) : false

  // Serial port options state
  const [serialPortOptions, setSerialPortOptions] = useState<SerialPortOption[]>([])
  const [isLoadingSerialPorts, setIsLoadingSerialPorts] = useState(false)

  // Transport type state
  const [transport, setTransport] = useState<'tcp' | 'rtu'>('tcp')
  const showTimeoutHelp = isBaremetal && transport === 'tcp'
  const unavailableTransport = TRANSPORT_OPTIONS.find(
    (option) => option.value === transport && !profile.transports.includes(option.value),
  )

  // TCP-specific state
  const [host, setHost] = useState('')
  const [port, setPort] = useState('')

  // RTU-specific state
  const [serialPort, setSerialPort] = useState('')
  const [baudRate, setBaudRate] = useState('9600')
  const [parity, setParity] = useState<'N' | 'E' | 'O'>('N')
  const [stopBits, setStopBits] = useState('1')
  const [dataBits, setDataBits] = useState('8')

  // Common state
  const [timeout, setTimeout] = useState('')
  const [slaveId, setSlaveId] = useState('')

  // UI state
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set())
  const [isModalOpen, setIsModalOpen] = useState(false)
  const [editingGroup, setEditingGroup] = useState<ModbusIOGroup | null>(null)
  const [importPreview, setImportPreview] = useState<IOGroupImportPreview | null>(null)
  const importInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (remoteDevice?.modbusTcpConfig) {
      const config = remoteDevice.modbusTcpConfig
      // Transport type (defaults to 'tcp' for backward compatibility)
      setTransport(config.transport || 'tcp')
      // TCP fields
      setHost(config.host ?? '127.0.0.1')
      setPort((config.port ?? 502).toString())
      // RTU fields — show the default serial port as a real value when
      // none is stored (the self-heal effect below persists it).
      setSerialPort(config.serialPort || defaultSerialPort)
      setBaudRate((config.baudRate ?? 9600).toString())
      setParity(config.parity ?? 'N')
      setStopBits((config.stopBits ?? 1).toString())
      setDataBits((config.dataBits ?? 8).toString())
      // Common fields
      setTimeout(config.timeout.toString())
      setSlaveId((config.slaveId ?? 1).toString())
    } else {
      setTransport('tcp')
      setHost('127.0.0.1')
      setPort('502')
      setSerialPort(defaultSerialPort)
      setBaudRate('9600')
      setParity('N')
      setStopBits('1')
      setDataBits('8')
      setTimeout('1000')
      setSlaveId('1')
    }
  }, [remoteDevice, defaultSerialPort])

  useEffect(() => {
    if (isEditingLocked || !defaultSerialPort) return
    const config = remoteDevice?.modbusTcpConfig
    if (config && (config.transport ?? 'tcp') === 'rtu' && !config.serialPort) {
      projectActions.updateRemoteDeviceConfig(deviceName, { serialPort: defaultSerialPort })
      sharedWorkspaceActions.handleFileAndWorkspaceSavedState(deviceName)
    }
  }, [remoteDevice, deviceName, defaultSerialPort, projectActions, sharedWorkspaceActions, isEditingLocked])

  const ioGroups = useMemo(
    () => remoteDevice?.modbusTcpConfig?.ioGroups || [],
    [remoteDevice?.modbusTcpConfig?.ioGroups],
  )

  // Fetch serial ports from runtime when transport is RTU and connected
  const fetchSerialPorts = useCallback(async () => {
    if (!isConnectedToRuntime) {
      setSerialPortOptions([])
      return
    }

    setIsLoadingSerialPorts(true)
    try {
      const result = await runtime.getSerialPorts()

      if (result.success && result.ports) {
        const options: SerialPortOption[] = result.ports.map((p) => ({
          value: p.device,
          label: p.description || p.device,
        }))
        setSerialPortOptions(options)
      } else {
        consoleActions.addLog({
          level: 'warning',
          message: `Failed to fetch serial ports: ${result.error || 'Unknown error'}`,
        })
        setSerialPortOptions([])
      }
    } catch (error) {
      consoleActions.addLog({
        level: 'warning',
        message: `Error fetching serial ports: ${getErrorMessage(error)}`,
      })
      setSerialPortOptions([])
    } finally {
      setIsLoadingSerialPorts(false)
    }
  }, [isConnectedToRuntime, runtime, consoleActions])

  // Fetch serial ports when transport changes to RTU or when runtime connection changes
  useEffect(() => {
    if (transport === 'rtu' && profile.rtuPorts.source === 'runtime') {
      void fetchSerialPorts()
    }
  }, [transport, isConnectedToRuntime, fetchSerialPorts, profile.rtuPorts.source])

  const handleHostBlur = useCallback(() => {
    if (host !== remoteDevice?.modbusTcpConfig?.host) {
      projectActions.updateRemoteDeviceConfig(deviceName, { host })
      sharedWorkspaceActions.handleFileAndWorkspaceSavedState(deviceName)
    }
  }, [host, deviceName, remoteDevice?.modbusTcpConfig?.host, projectActions, sharedWorkspaceActions])

  const handlePortBlur = useCallback(() => {
    const portNum = parseInt(port, 10)
    if (!isNaN(portNum) && portNum !== remoteDevice?.modbusTcpConfig?.port) {
      projectActions.updateRemoteDeviceConfig(deviceName, { port: portNum })
      sharedWorkspaceActions.handleFileAndWorkspaceSavedState(deviceName)
    }
  }, [port, deviceName, remoteDevice?.modbusTcpConfig?.port, projectActions, sharedWorkspaceActions])

  const handleTimeoutBlur = useCallback(() => {
    const timeoutNum = parseInt(timeout, 10)
    if (!isNaN(timeoutNum) && timeoutNum !== remoteDevice?.modbusTcpConfig?.timeout) {
      projectActions.updateRemoteDeviceConfig(deviceName, { timeout: timeoutNum })
      sharedWorkspaceActions.handleFileAndWorkspaceSavedState(deviceName)
    }
  }, [timeout, deviceName, remoteDevice?.modbusTcpConfig?.timeout, projectActions, sharedWorkspaceActions])

  const handleSlaveIdBlur = useCallback(() => {
    const slaveIdNum = parseInt(slaveId, 10)
    const minSlaveId = transport === 'rtu' ? SLAVE_ID_RTU_MIN : SLAVE_ID_TCP_MIN
    const maxSlaveId = transport === 'rtu' ? SLAVE_ID_RTU_MAX : SLAVE_ID_TCP_MAX
    if (
      !isNaN(slaveIdNum) &&
      slaveIdNum >= minSlaveId &&
      slaveIdNum <= maxSlaveId &&
      slaveIdNum !== remoteDevice?.modbusTcpConfig?.slaveId
    ) {
      projectActions.updateRemoteDeviceConfig(deviceName, { slaveId: slaveIdNum })
      sharedWorkspaceActions.handleFileAndWorkspaceSavedState(deviceName)
    }
  }, [slaveId, transport, deviceName, remoteDevice?.modbusTcpConfig?.slaveId, projectActions, sharedWorkspaceActions])

  const handleReconnectChange = useCallback(
    (checked: boolean) => {
      projectActions.updateRemoteDeviceConfig(deviceName, { reconnect: checked })
      sharedWorkspaceActions.handleFileAndWorkspaceSavedState(deviceName)
    },
    [deviceName, projectActions, sharedWorkspaceActions],
  )

  // Transport type handler
  const handleTransportChange = useCallback(
    (newTransport: ModbusMasterTransport) => {
      setTransport(newTransport)
      projectActions.updateRemoteDeviceConfig(deviceName, { transport: newTransport })
      sharedWorkspaceActions.handleFileAndWorkspaceSavedState(deviceName)
    },
    [deviceName, projectActions, sharedWorkspaceActions],
  )

  // RTU field handlers
  const handleSerialPortChange = useCallback(
    (value: string) => {
      setSerialPort(value)
      projectActions.updateRemoteDeviceConfig(deviceName, { serialPort: value })
      sharedWorkspaceActions.handleFileAndWorkspaceSavedState(deviceName)
    },
    [deviceName, projectActions, sharedWorkspaceActions],
  )

  const handleBaudRateChange = useCallback(
    (value: string) => {
      setBaudRate(value)
      projectActions.updateRemoteDeviceConfig(deviceName, { baudRate: parseInt(value, 10) })
      sharedWorkspaceActions.handleFileAndWorkspaceSavedState(deviceName)
    },
    [deviceName, projectActions, sharedWorkspaceActions],
  )

  const handleParityChange = useCallback(
    (value: 'N' | 'E' | 'O') => {
      setParity(value)
      projectActions.updateRemoteDeviceConfig(deviceName, { parity: value })
      sharedWorkspaceActions.handleFileAndWorkspaceSavedState(deviceName)
    },
    [deviceName, projectActions, sharedWorkspaceActions],
  )

  const handleStopBitsChange = useCallback(
    (value: string) => {
      setStopBits(value)
      projectActions.updateRemoteDeviceConfig(deviceName, { stopBits: parseInt(value, 10) })
      sharedWorkspaceActions.handleFileAndWorkspaceSavedState(deviceName)
    },
    [deviceName, projectActions, sharedWorkspaceActions],
  )

  const handleDataBitsChange = useCallback(
    (value: string) => {
      setDataBits(value)
      projectActions.updateRemoteDeviceConfig(deviceName, { dataBits: parseInt(value, 10) })
      sharedWorkspaceActions.handleFileAndWorkspaceSavedState(deviceName)
    },
    [deviceName, projectActions, sharedWorkspaceActions],
  )

  const handleToggleExpand = useCallback((groupId: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(groupId)) {
        next.delete(groupId)
      } else {
        next.add(groupId)
      }
      return next
    })
  }, [])

  const handleOpenAddModal = useCallback(() => {
    setEditingGroup(null)
    setIsModalOpen(true)
  }, [])

  const handleOpenEditModal = useCallback(
    (groupId: string) => {
      const group = ioGroups.find((g) => g.id === groupId)
      if (group) {
        setEditingGroup(group)
        setIsModalOpen(true)
      }
    },
    [ioGroups],
  )

  const handleCloseModal = useCallback(() => {
    setIsModalOpen(false)
    setEditingGroup(null)
  }, [])

  const handleSubmitIOGroup = useCallback(
    (data: {
      name: string
      functionCode: '1' | '2' | '3' | '4' | '5' | '6' | '15' | '16'
      cycleTime: number
      offset: string
      length: number
      errorHandling: 'keep-last-value' | 'set-to-zero'
    }) => {
      if (editingGroup) {
        projectActions.updateIOGroup(deviceName, editingGroup.id, data)
      } else {
        projectActions.addIOGroup(deviceName, {
          id: uuidv4(),
          ...data,
        })
      }
      sharedWorkspaceActions.handleFileAndWorkspaceSavedState(deviceName)
    },
    [deviceName, projectActions, editingGroup, sharedWorkspaceActions],
  )

  const handleDeleteIOGroup = useCallback(
    (groupId: string) => {
      projectActions.deleteIOGroup(deviceName, groupId)
      sharedWorkspaceActions.handleFileAndWorkspaceSavedState(deviceName)
    },
    [deviceName, projectActions, sharedWorkspaceActions],
  )

  const handleUpdateAlias = useCallback(
    (ioGroupId: string, ioPointId: string, alias: string) => {
      projectActions.updateIOPointAlias(deviceName, ioGroupId, ioPointId, alias)
      sharedWorkspaceActions.handleFileAndWorkspaceSavedState(deviceName)
    },
    [deviceName, projectActions, sharedWorkspaceActions],
  )

  const handleExport = useCallback(
    (format: IOGroupTransferFormat) => {
      if (ioGroups.length === 0) return
      const content = format === 'csv' ? serializeIOGroupsToCsv(ioGroups) : serializeIOGroupsToJson(ioGroups)
      downloadTextFile(buildIOGroupExportFileName(deviceName, format), content, IO_GROUP_FILE_MIME_TYPES[format])
    },
    [ioGroups, deviceName],
  )

  const handleImportFileSelected = useCallback(async (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.target
    const file = input.files?.[0]
    // Reset so picking the same file again (after fixing it) still fires onChange.
    input.value = ''
    if (!file) return

    if (file.size > IO_GROUP_IMPORT_MAX_FILE_BYTES) {
      toast({
        title: 'File too large',
        description: `${file.name} is ${(file.size / 1024 / 1024).toFixed(1)} MB. The maximum is ${
          IO_GROUP_IMPORT_MAX_FILE_BYTES / 1024 / 1024
        } MB.`,
        variant: 'fail',
      })
      return
    }

    try {
      const { text, encoding } = decodeIOGroupFile(await file.arrayBuffer())
      setImportPreview({
        fileName: file.name,
        result: parseIOGroupsFile(file.name, text),
        encodingNote:
          encoding === 'windows-1252'
            ? 'The file is not UTF-8 and was read as Windows-1252 (Excel "CSV (Comma delimited)"). Check that accented names look right, or save it as "CSV UTF-8".'
            : undefined,
      })
    } catch (error) {
      toast({ title: 'Could not read file', description: getErrorMessage(error), variant: 'fail' })
    }
  }, [])

  const handleConfirmImport = useCallback(
    (drafts: IOGroupDraft[], mode: IOGroupImportMode) => {
      const result = projectActions.importIOGroups(
        deviceName,
        drafts.map((draft) => ({ id: uuidv4(), ...draft })),
        { replace: mode === 'replace' },
      )
      if (!result.ok) {
        toast({ title: result.title ?? 'Import failed', description: result.message, variant: 'fail' })
        return
      }
      sharedWorkspaceActions.handleFileAndWorkspaceSavedState(deviceName)
      if (mode === 'replace') setExpandedGroups(new Set())
      const summary = `${drafts.length} IO group${drafts.length > 1 ? 's' : ''} imported into ${deviceName}${
        mode === 'replace' ? ' (existing groups replaced)' : ''
      }.`
      consoleActions.addLog({ level: 'info', message: `${summary} Source: ${importPreview?.fileName ?? 'file'}` })
      toast({ title: 'Import complete', description: summary, variant: 'default' })
      setImportPreview(null)
    },
    [deviceName, projectActions, sharedWorkspaceActions, consoleActions, importPreview],
  )

  const inputStyles =
    'h-[30px] w-full max-w-[200px] rounded-md border border-neutral-300 bg-white px-2 py-1 font-caption text-cp-sm font-medium text-neutral-850 outline-none focus:border-brand-medium-dark dark:border-neutral-850 dark:bg-neutral-950 dark:text-neutral-300'

  if (protocol !== 'modbus-tcp') {
    return (
      <div aria-label='Remote device content container' className='flex h-full w-full flex-col overflow-hidden p-4'>
        <div className='mb-4'>
          <h2 className='text-lg font-semibold text-neutral-1000 dark:text-neutral-100'>Remote Device: {deviceName}</h2>
          <p className='text-sm text-neutral-600 dark:text-neutral-400'>Protocol: {protocol}</p>
        </div>
        <div className='flex flex-1 items-center justify-center rounded-lg border border-dashed border-neutral-300 dark:border-neutral-700'>
          <p className='text-sm text-neutral-500 dark:text-neutral-400'>
            Configuration for this protocol is not yet available.
          </p>
        </div>
      </div>
    )
  }

  const selectTriggerStyles =
    'flex h-[30px] w-full max-w-[200px] items-center justify-between gap-1 rounded-md border border-neutral-300 bg-white px-2 py-1 font-caption text-cp-sm font-medium text-neutral-850 outline-none data-[state=open]:border-brand-medium-dark dark:border-neutral-850 dark:bg-neutral-950 dark:text-neutral-300'

  const selectContentStyles =
    'h-fit max-h-[200px] w-[--radix-select-trigger-width] overflow-y-auto rounded-lg border border-neutral-300 bg-white outline-none drop-shadow-lg dark:border-brand-medium-dark dark:bg-neutral-950'

  const selectItemStyles = cn(
    'data-[state=checked]:[&:not(:hover)]:bg-neutral-100 data-[state=checked]:dark:[&:not(:hover)]:bg-neutral-900',
    'flex w-full cursor-pointer items-center justify-start px-2 py-1 outline-none hover:bg-neutral-100 dark:hover:bg-neutral-800',
  )

  return (
    <div
      aria-label='Remote device content container'
      className='flex h-full w-full flex-col overflow-y-auto overflow-x-hidden p-4'
    >
      <div className='mb-4'>
        <h2 className='text-lg font-semibold text-neutral-1000 dark:text-neutral-100'>Remote Device: {deviceName}</h2>
        <p className='text-sm text-neutral-600 dark:text-neutral-400'>
          Protocol: Modbus {transport === 'tcp' ? '(TCP/IP)' : '(RTU/Serial)'}
        </p>
      </div>

      <EditingLockBoundary className='contents'>
        <div className='mb-6 flex flex-wrap gap-6'>
          {/* Transport Type Selector */}
          <div className='flex items-center gap-2'>
            <Label className='whitespace-nowrap text-xs text-neutral-950 dark:text-white'>Transport</Label>
            <Select
              value={transport}
              onValueChange={(v) => {
                const option = transportOptions.find((entry) => entry.value === v)
                if (option) handleTransportChange(option.value)
              }}
            >
              <SelectTrigger
                withIndicator
                placeholder='Select transport'
                className={selectTriggerStyles}
                data-testid='remote-device-transport-select'
              />
              <SelectContent className={selectContentStyles}>
                {transportOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value} className={selectItemStyles}>
                    <span className='text-start font-caption text-xs font-normal text-neutral-700 dark:text-neutral-100'>
                      {option.label}
                    </span>
                  </SelectItem>
                ))}
                {unavailableTransport && (
                  <SelectItem
                    value={unavailableTransport.value}
                    disabled
                    className={cn(
                      selectItemStyles,
                      'cursor-not-allowed hover:bg-transparent dark:hover:bg-transparent',
                    )}
                    data-testid='remote-device-transport-unavailable-option'
                  >
                    <span className='text-start font-caption text-xs font-normal text-neutral-400 dark:text-neutral-500'>
                      {unavailableTransportLabel(unavailableTransport.label)}
                    </span>
                  </SelectItem>
                )}
              </SelectContent>
            </Select>
          </div>

          {/* TCP-specific fields */}
          {transport === 'tcp' && (
            <>
              <div className='flex items-center gap-2'>
                <Label className='whitespace-nowrap text-xs text-neutral-950 dark:text-white'>IP Address</Label>
                <InputWithRef
                  value={host}
                  onChange={(e) => setHost(e.target.value)}
                  onBlur={handleHostBlur}
                  placeholder='127.0.0.1'
                  className={inputStyles}
                  data-testid='remote-device-host-input'
                />
              </div>
              <div className='flex items-center gap-2'>
                <Label className='whitespace-nowrap text-xs text-neutral-950 dark:text-white'>Port</Label>
                <InputWithRef
                  type='number'
                  value={port}
                  onChange={(e) => setPort(e.target.value)}
                  onBlur={handlePortBlur}
                  placeholder='502'
                  className={inputStyles}
                  data-testid='remote-device-port-input'
                />
              </div>
              <div className='flex max-w-[420px] flex-col gap-1'>
                <div className='flex items-center gap-2'>
                  <Label htmlFor={reconnectId} className='whitespace-nowrap text-xs text-neutral-950 dark:text-white'>
                    Reconnect
                  </Label>
                  <Checkbox
                    id={reconnectId}
                    checked={reconnect}
                    onCheckedChange={(checked) => handleReconnectChange(checked === true)}
                    aria-describedby={reconnectHelpId}
                    data-testid='remote-device-reconnect-checkbox'
                  />
                </div>
                <p id={reconnectHelpId} data-testid='remote-device-reconnect-help' className={HINT_STYLES}>
                  {RECONNECT_HELP}
                </p>
              </div>
              {profile.showBoardLinks && (
                <TooltipProvider>
                  <BoardScreenLink
                    label='Board network settings'
                    screen={profile.vppScreens.network}
                    reason={noBoardPage('network')}
                    onOpen={openVppScreen}
                    testId='remote-device-board-network-link'
                  />
                </TooltipProvider>
              )}
            </>
          )}

          {/* RTU-specific fields */}
          {transport === 'rtu' && (
            <>
              <div className='flex items-center gap-2' data-testid='remote-device-serial-port-select'>
                <Label className='whitespace-nowrap text-xs text-neutral-950 dark:text-white'>Serial Port</Label>
                {boardRtuPorts ? (
                  <SerialPortCombobox
                    value={serialPort}
                    onValueChange={handleSerialPortChange}
                    options={boardSerialPortOptions}
                    placeholder={defaultSerialPort}
                    allowCustom={false}
                    emptyMessage='This board has no UART for Modbus RTU.'
                  />
                ) : (
                  <SerialPortCombobox
                    value={serialPort}
                    onValueChange={handleSerialPortChange}
                    options={serialPortOptions}
                    isLoading={isLoadingSerialPorts}
                    placeholder='/dev/ttyUSB0'
                  />
                )}
              </div>
              <div className='flex items-center gap-2'>
                <Label className='whitespace-nowrap text-xs text-neutral-950 dark:text-white'>Baud Rate</Label>
                <Select value={baudRate} onValueChange={handleBaudRateChange}>
                  <SelectTrigger withIndicator placeholder='Select baud rate' className={selectTriggerStyles} />
                  <SelectContent className={selectContentStyles}>
                    {BAUD_RATE_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value} className={selectItemStyles}>
                        <span className='text-start font-caption text-xs font-normal text-neutral-700 dark:text-neutral-100'>
                          {option.label}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className='flex items-center gap-2'>
                <Label className='whitespace-nowrap text-xs text-neutral-950 dark:text-white'>Parity</Label>
                <Select value={parity} onValueChange={(v) => handleParityChange(v as 'N' | 'E' | 'O')}>
                  <SelectTrigger withIndicator placeholder='Select parity' className={selectTriggerStyles} />
                  <SelectContent className={selectContentStyles}>
                    {PARITY_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value} className={selectItemStyles}>
                        <span className='text-start font-caption text-xs font-normal text-neutral-700 dark:text-neutral-100'>
                          {option.label}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className='flex items-center gap-2'>
                <Label className='whitespace-nowrap text-xs text-neutral-950 dark:text-white'>Stop Bits</Label>
                <Select value={stopBits} onValueChange={handleStopBitsChange}>
                  <SelectTrigger withIndicator placeholder='Select stop bits' className={selectTriggerStyles} />
                  <SelectContent className={selectContentStyles}>
                    {STOP_BITS_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value} className={selectItemStyles}>
                        <span className='text-start font-caption text-xs font-normal text-neutral-700 dark:text-neutral-100'>
                          {option.label}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className='flex items-center gap-2'>
                <Label className='whitespace-nowrap text-xs text-neutral-950 dark:text-white'>Data Bits</Label>
                <Select value={dataBits} onValueChange={handleDataBitsChange}>
                  <SelectTrigger withIndicator placeholder='Select data bits' className={selectTriggerStyles} />
                  <SelectContent className={selectContentStyles}>
                    {DATA_BITS_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value} className={selectItemStyles}>
                        <span className='text-start font-caption text-xs font-normal text-neutral-700 dark:text-neutral-100'>
                          {option.label}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {profile.showBoardLinks && (
                <TooltipProvider>
                  <BoardScreenLink
                    label='Board serial settings'
                    screen={profile.vppScreens.serial}
                    reason={noBoardPage('serial')}
                    onOpen={openVppScreen}
                    testId='remote-device-board-serial-link'
                  />
                </TooltipProvider>
              )}
            </>
          )}

          {/* Common fields - Timeout and Slave ID */}
          <div className='flex max-w-[420px] flex-col gap-1'>
            <div className='flex items-center gap-2'>
              <Label className='whitespace-nowrap text-xs text-neutral-950 dark:text-white'>Timeout (ms)</Label>
              <InputWithRef
                type='number'
                value={timeout}
                onChange={(e) => setTimeout(e.target.value)}
                onBlur={handleTimeoutBlur}
                placeholder='1000'
                className={inputStyles}
                aria-describedby={showTimeoutHelp ? timeoutHelpId : undefined}
                data-testid='remote-device-timeout-input'
              />
            </div>
            {showTimeoutHelp && (
              <p id={timeoutHelpId} data-testid='remote-device-timeout-help' className={HINT_STYLES}>
                {BAREMETAL_TIMEOUT_HELP}
              </p>
            )}
          </div>
          <div className='flex items-center gap-2'>
            <Label className='whitespace-nowrap text-xs text-neutral-950 dark:text-white'>Slave ID</Label>
            <InputWithRef
              type='number'
              value={slaveId}
              onChange={(e) => setSlaveId(e.target.value)}
              onBlur={handleSlaveIdBlur}
              placeholder='1'
              min={transport === 'rtu' ? SLAVE_ID_RTU_MIN : SLAVE_ID_TCP_MIN}
              max={transport === 'rtu' ? SLAVE_ID_RTU_MAX : SLAVE_ID_TCP_MAX}
              className={inputStyles}
              data-testid='remote-device-slave-id-input'
            />
          </div>
        </div>
      </EditingLockBoundary>

      <div data-testid='remote-device-io-mapping' className='flex min-h-[200px] flex-1 flex-col overflow-hidden'>
        <div className='mb-2 flex items-center justify-between'>
          <h3 className='text-sm font-medium text-neutral-950 dark:text-neutral-100'>IO Tag Mapping</h3>
          <div className='flex items-center gap-1'>
            <input
              ref={importInputRef}
              type='file'
              data-testid='io-group-import-input'
              disabled={isEditingLocked}
              accept='.csv,.json,text/csv,application/json'
              onChange={(e) => void handleImportFileSelected(e)}
              className='hidden'
              aria-hidden
              tabIndex={-1}
            />
            <button
              type='button'
              id='import-io-groups-button'
              data-testid='io-group-import-button'
              disabled={isEditingLocked}
              onClick={() => importInputRef.current?.click()}
              className={TOOLBAR_BUTTON_CLASS}
              title='Import IO groups from a CSV or JSON file'
            >
              <Upload className='h-3.5 w-3.5' />
              Import
            </button>
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild disabled={ioGroups.length === 0}>
                <button
                  type='button'
                  id='export-io-groups-button'
                  data-editing-lock-exempt
                  data-testid='io-group-export-button'
                  className={TOOLBAR_BUTTON_CLASS}
                  title={ioGroups.length === 0 ? 'Add IO groups to enable export' : 'Export IO groups'}
                >
                  <Download className='h-3.5 w-3.5' />
                  Export
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  align='end'
                  sideOffset={4}
                  className='z-[60] min-w-[120px] overflow-hidden rounded-md border border-neutral-200 bg-white py-1 shadow-lg dark:border-brand-medium-dark dark:bg-neutral-950'
                >
                  {(['csv', 'json'] as const).map((format) => (
                    <DropdownMenu.Item
                      key={format}
                      data-testid={`io-group-export-${format}`}
                      onSelect={() => handleExport(format)}
                      className='flex cursor-pointer select-none items-center px-3 py-1.5 text-xs font-medium text-neutral-850 outline-none hover:bg-neutral-100 data-[highlighted]:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-900 dark:data-[highlighted]:bg-neutral-900'
                    >
                      {format === 'csv' ? 'CSV (.csv)' : 'JSON (.json)'}
                    </DropdownMenu.Item>
                  ))}
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
            <TableActions
              actions={[
                {
                  ariaLabel: 'Add IO Group',
                  disabled: isEditingLocked,
                  onClick: handleOpenAddModal,
                  icon: <PlusIcon className='h-4 w-4 stroke-brand' />,
                  id: 'add-io-group-button',
                },
              ]}
              buttonProps={{
                className:
                  'rounded-md p-1 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50 disabled:cursor-not-allowed',
              }}
            />
          </div>
        </div>

        <div className='flex-1 overflow-auto rounded-lg border border-neutral-200 dark:border-neutral-800'>
          <TooltipProvider>
            <table className='w-full table-fixed'>
              <thead className='sticky top-0 bg-neutral-100 dark:bg-neutral-900'>
                <tr>
                  <th className='w-8 px-2 py-2'></th>
                  <th className='w-[14%] px-2 py-2 text-left text-xs font-medium text-neutral-700 dark:text-neutral-300'>
                    Name
                  </th>
                  <th className='w-[18%] px-2 py-2 text-left text-xs font-medium text-neutral-700 dark:text-neutral-300'>
                    Type
                  </th>
                  <th className='w-[15%] px-2 py-2 text-left text-xs font-medium text-neutral-700 dark:text-neutral-300'>
                    Address
                  </th>
                  <th className='w-[7%] px-2 py-2 text-left text-xs font-medium text-neutral-700 dark:text-neutral-300'>
                    Offset
                  </th>
                  <th className='w-[7%] px-2 py-2 text-left text-xs font-medium text-neutral-700 dark:text-neutral-300'>
                    Length
                  </th>
                  <th className='w-[17%] px-2 py-2 text-left text-xs font-medium text-neutral-700 dark:text-neutral-300'>
                    Function Code
                  </th>
                  <th className='px-2 py-2 text-left text-xs font-medium text-neutral-700 dark:text-neutral-300'>
                    Alias
                  </th>
                  <th className='w-20 px-2 py-2 text-right text-xs font-medium text-neutral-700 dark:text-neutral-300'>
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody>
                {ioGroups.length === 0 ? (
                  <tr>
                    <td colSpan={9} className='px-4 py-8 text-center text-sm text-neutral-500 dark:text-neutral-400'>
                      No IO groups configured. Click the + button to add one, or Import a CSV / JSON file.
                    </td>
                  </tr>
                ) : (
                  ioGroups.map((ioGroup: ModbusIOGroup) => (
                    <IOGroupRow
                      key={ioGroup.id}
                      ioGroup={ioGroup}
                      isExpanded={expandedGroups.has(ioGroup.id)}
                      onToggleExpand={() => handleToggleExpand(ioGroup.id)}
                      onEdit={() => handleOpenEditModal(ioGroup.id)}
                      onDelete={() => handleDeleteIOGroup(ioGroup.id)}
                      onUpdateAlias={(ioPointId, alias) => handleUpdateAlias(ioGroup.id, ioPointId, alias)}
                    />
                  ))
                )}
              </tbody>
            </table>
          </TooltipProvider>
        </div>
      </div>

      <EditingLockBoundary className='contents'>
        <IOGroupModal
          isOpen={isModalOpen}
          onClose={handleCloseModal}
          onSubmit={handleSubmitIOGroup}
          editingGroup={editingGroup}
          otherGroupNames={ioGroups.filter((g) => g.id !== editingGroup?.id).map((g) => g.name)}
        />

        <ImportIOGroupsModal
          preview={importPreview}
          existingGroupNames={ioGroups.map((g) => g.name)}
          onClose={() => setImportPreview(null)}
          onConfirm={handleConfirmImport}
        />
      </EditingLockBoundary>
    </div>
  )
}

export { RemoteDeviceEditor, TOOLBAR_BUTTON_CLASS }
