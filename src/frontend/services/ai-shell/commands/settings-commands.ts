import type { S7CommBufferType, S7CommDataBlock } from '../../../../middleware/shared/ports/types'
import { defaultHmiSettings, parseHmiSettings } from '../../../../middleware/shared/utils/hmi/settings'
import type { OpenPLCStore } from '../../../store'
import type { ParsedArgs } from './args'
import { buildWith, type BuiltCommand, describedCommand, refuse, usage } from './command-kit'
import { ArgumentError, parseAssignments, parseBoolean, parseChoice, parseInteger, requireFlag } from './values'

const BUFFER_TYPES: readonly S7CommBufferType[] = [
  'input',
  'output',
  'memory',
  'bool_input',
  'bool_output',
  'bool_memory',
  'byte_input',
  'byte_output',
  'int_input',
  'int_output',
  'int_memory',
  'dint_input',
  'dint_output',
  'dint_memory',
  'lint_input',
  'lint_output',
  'lint_memory',
]
const DATA_BLOCK_KEYS = ['db', 'size', 'type', 'start', 'bits', 'description'] as const
const HMI_SETTING_KEYS = [
  'startScreen',
  'framePeriodMs',
  'pin.enabled',
  'pin.value',
  'relock.mode',
  'relock.minutes',
  'defaultTheme',
  'fontVariant',
  'touchCalibration.mode',
] as const
const ROLES = ['engineer', 'operator', 'viewer'] as const

export const SETTINGS_HELP = [
  `openplc server data-block add <server> --db <1-65535> --size <1-65536> --type ${BUFFER_TYPES.join('|')} [--start <0-65535>] [--bits true|false] [--description <text>]`,
  `openplc server data-block set <server> <db> key=value ... (${DATA_BLOCK_KEYS.join(', ')})`,
  'openplc server data-block remove <server> <db>',
  `openplc hmi settings set key=value ... (${HMI_SETTING_KEYS.join(', ')}, roles.<screen>=engineer,operator,viewer|none)`,
]

const help = () => SETTINGS_HELP.join('\n  ')

const s7Config = (store: OpenPLCStore, server: string) =>
  store.getState().project.data.servers?.find((s) => s.name === server)?.s7commSlaveConfig

type BlockFields = Partial<Record<(typeof DATA_BLOCK_KEYS)[number], string>>

function blockWith(base: S7CommDataBlock, fields: BlockFields): S7CommDataBlock {
  return {
    dbNumber: fields.db === undefined ? base.dbNumber : parseInteger('db', fields.db, 1, 65535),
    description: fields.description ?? base.description,
    sizeBytes: fields.size === undefined ? base.sizeBytes : parseInteger('size', fields.size, 1, 65536),
    mapping: {
      type: fields.type === undefined ? base.mapping.type : parseChoice('type', fields.type, BUFFER_TYPES),
      startBuffer:
        fields.start === undefined ? base.mapping.startBuffer : parseInteger('start', fields.start, 0, 65535),
      bitAddressing: fields.bits === undefined ? base.mapping.bitAddressing : parseBoolean('bits', fields.bits),
    },
  }
}

const EMPTY_BLOCK: S7CommDataBlock = {
  dbNumber: 1,
  description: '',
  sizeBytes: 1,
  mapping: { type: 'memory', startBuffer: 0, bitAddressing: false },
}

function dataBlockCommand(verb: string, args: ParsedArgs): BuiltCommand {
  const [server, db, ...settings] = args.positional
  if (!server) return usage(help())
  const label = `S7 server ${server} data blocks`
  if (verb === 'add') {
    const block = blockWith(EMPTY_BLOCK, {
      db: requireFlag(args.flags, 'db'),
      size: requireFlag(args.flags, 'size'),
      type: requireFlag(args.flags, 'type'),
      start: args.flags.start,
      bits: args.flags.bits,
      description: args.flags.description,
    })
    return describedCommand(
      label,
      (store) => s7Config(store, server)?.dataBlocks,
      (store) => {
        const config = s7Config(store, server)
        if (!config) return refuse(`${server} is not an S7 server`)
        if (config.dataBlocks.some((b) => b.dbNumber === block.dbNumber)) return refuse(`DB${block.dbNumber} exists`)
        store.getState().projectActions.addS7CommDataBlock(server, block)
        return { ok: true }
      },
    )
  }
  if (!db) return usage(help())
  const dbNumber = parseInteger('db', db, 1, 65535)
  if (verb === 'remove') {
    return describedCommand(
      label,
      (store) => s7Config(store, server)?.dataBlocks,
      (store) => {
        const index = s7Config(store, server)?.dataBlocks.findIndex((b) => b.dbNumber === dbNumber) ?? -1
        if (index < 0) return refuse(`${server} has no DB${dbNumber}`)
        store.getState().projectActions.removeS7CommDataBlock(server, index)
        return { ok: true }
      },
    )
  }
  if (verb === 'set') {
    const fields: BlockFields = Object.fromEntries(parseAssignments(settings, DATA_BLOCK_KEYS))
    return describedCommand(
      label,
      (store) => s7Config(store, server)?.dataBlocks,
      (store) => {
        const blocks = s7Config(store, server)?.dataBlocks ?? []
        const index = blocks.findIndex((b) => b.dbNumber === dbNumber)
        if (index < 0) return refuse(`${server} has no DB${dbNumber}`)
        const next = blockWith(blocks[index], fields)
        if (next.dbNumber !== dbNumber && blocks.some((b) => b.dbNumber === next.dbNumber)) {
          return refuse(`DB${next.dbNumber} exists`)
        }
        store.getState().projectActions.updateS7CommDataBlock(server, index, next)
        return { ok: true }
      },
    )
  }
  return usage(help())
}

/** A JSON copy of the settings, with `path` set to `value`; objects on the way are created. */
function withSetting(settings: unknown, path: string, value: unknown): unknown {
  const root: unknown = JSON.parse(JSON.stringify(settings))
  const keys = path.split('.')
  let node = root
  keys.forEach((key, depth) => {
    if (typeof node !== 'object' || node === null) throw new ArgumentError(`${path} cannot be set`)
    if (depth === keys.length - 1) {
      Reflect.set(node, key, value)
      return
    }
    if (typeof Reflect.get(node, key) !== 'object' || Reflect.get(node, key) === null) Reflect.set(node, key, {})
    node = Reflect.get(node, key)
  })
  return root
}

function settingValue(key: string, value: string): unknown {
  if (key.startsWith('roles.')) {
    const granted = value === 'none' ? [] : value.split(',').map((role) => parseChoice('role', role.trim(), ROLES))
    return {
      engineer: granted.includes('engineer'),
      operator: granted.includes('operator'),
      viewer: granted.includes('viewer'),
    }
  }
  if (key === 'framePeriodMs' || key === 'relock.minutes') return parseInteger(key, value)
  if (key === 'pin.enabled') return parseBoolean(key, value)
  return value
}

function hmiSettingsCommand(args: ParsedArgs): BuiltCommand {
  const [action, ...settings] = args.positional
  if (action !== 'set' || settings.length === 0) return usage(help())
  const roleKeys = settings.map((s) => s.split('=')[0]).filter((key) => /^roles\.[A-Za-z_][A-Za-z0-9_]*$/.test(key))
  const assignments = parseAssignments(settings, [...HMI_SETTING_KEYS, ...roleKeys])
  return describedCommand(
    'HMI settings',
    (store) => store.getState().project.data.hmi?.settings,
    (store) => {
      const hmi = store.getState().project.data.hmi
      if (!hmi) return refuse('the project has no HMI; create a screen first')
      const base = hmi.settings ?? defaultHmiSettings()
      let draft: unknown = base
      for (const [key, value] of assignments) {
        if (key.startsWith('relock.')) continue
        draft = withSetting(draft, key, settingValue(key, value))
      }
      const mode = assignments.get('relock.mode')
      const minutes = assignments.get('relock.minutes')
      if (mode !== undefined || minutes !== undefined) {
        const relock =
          parseChoice('relock.mode', mode ?? 'idle', ['never', 'idle'] as const) === 'never'
            ? { mode: 'never' }
            : {
                mode: 'idle',
                minutes:
                  minutes !== undefined
                    ? parseInteger('relock.minutes', minutes)
                    : base.relock.mode === 'idle'
                      ? base.relock.minutes
                      : 15,
              }
        draft = withSetting(draft, 'relock', relock)
      }
      const final = parseHmiSettings(draft)
      if (!final.ok) return refuse(`HMI settings: ${final.errors.join('; ')}`)
      const start = final.settings.startScreen
      if (start && !hmi.screens.some((screen) => screen.name === start)) {
        return refuse(`startScreen ${start} is not a screen`)
      }
      store.getState().projectActions.updateHmiSettings(final.settings)
      return { ok: true }
    },
  )
}

/** S7 data blocks and HMI settings; undefined for every other command. */
export function buildSettingsCommand(noun: string, verb: string, args: ParsedArgs): BuiltCommand | undefined {
  if (noun === 'server' && verb === 'data-block') {
    const [action = '', ...rest] = args.positional
    return buildWith(help(), () => dataBlockCommand(action, { ...args, positional: rest }))
  }
  if (noun === 'hmi' && verb === 'settings') return buildWith(help(), () => hmiSettingsCommand(args))
  return undefined
}
