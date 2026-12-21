import type { OpenPLCStore } from '../../../store'
import { findAllReferencesToDataType } from '../../../utils/data-type-references'
import type { ApplyResult } from '../apply-code-text'
import type { ParsedArgs } from './args'
import { built, type BuiltCommand, fromResponse, refuse, summarizedCommand, usage } from './command-kit'

const POU_TYPES = ['program', 'function', 'function-block'] as const
const POU_LANGUAGES = ['st', 'il', 'python', 'cpp', 'ld', 'fbd', 'sfc'] as const
const DATA_TYPE_KINDS = ['structure', 'enumerated', 'array'] as const
const HMI_KINDS = ['screen', 'widget'] as const

type PouType = (typeof POU_TYPES)[number]
type PouLanguage = (typeof POU_LANGUAGES)[number]

const pick = <T extends string>(allowed: readonly T[], value: string | undefined): T | undefined =>
  allowed.find((item) => item === value)

const LANGUAGE_LABEL: Record<PouLanguage, string> = {
  st: 'ST',
  il: 'IL',
  python: 'Python',
  cpp: 'C/C++',
  ld: 'Ladder',
  fbd: 'FBD',
  sfc: 'SFC',
}

/** The summary of deleting POU `name`: an SFC POU names the blocks that go with it. */
function deleteSummary(store: OpenPLCStore, name: string): string {
  const blocks = store
    .getState()
    .sfcBlocks.filter((block) => block.pou === name)
    .map((block) => block.name)
  return blocks.length === 0 ? `Delete POU ${name}` : `Delete POU ${name} with its blocks ${blocks.join(', ')}`
}

function pouCommand(verb: string, args: ParsedArgs): BuiltCommand {
  const [name, newName] = args.positional
  if (verb === 'create') {
    const type = pick(POU_TYPES, args.flags.type)
    const language = pick(POU_LANGUAGES, args.flags.language)
    if (!name || !type || !language) {
      return usage(`openplc pou create <name> --type ${POU_TYPES.join('|')} --language ${POU_LANGUAGES.join('|')}`)
    }
    if (type === 'function' && language === 'sfc') {
      return usage('SFC is for programs and function blocks: --type program|function-block --language sfc')
    }
    return built(`Create ${LANGUAGE_LABEL[language]} ${type} ${name}`, (store) =>
      createPou(store, name, type, language),
    )
  }
  if (verb === 'delete' && name) {
    return summarizedCommand(
      `Delete POU ${name}`,
      (store) => deleteSummary(store, name),
      (store) => {
        if (!store.getState().project.data.pous.some((pou) => pou.name === name)) {
          return refuse(`POU ${name} does not exist`)
        }
        const block = store.getState().sfcBlocks.find((candidate) => candidate.name === name)
        if (block) return refuse(`${name} is a block of ${block.pou}: remove it with openplc sfc block remove`)
        return fromResponse(store.getState().pouActions.delete(name), `POU ${name} not deleted`)
      },
    )
  }
  if (verb === 'rename' && name && newName) {
    return built(`Rename POU ${name} to ${newName}`, (store) =>
      fromResponse(store.getState().pouActions.rename(name, newName), `POU ${name} not renamed`),
    )
  }
  return usage('openplc pou create|delete|rename ...')
}

function createPou(store: OpenPLCStore, name: string, type: PouType, language: PouLanguage): ApplyResult {
  return fromResponse(store.getState().pouActions.create({ type, name, language }), `POU ${name} not created`)
}

function dataTypeReferences(store: OpenPLCStore, name: string): number {
  const data = store.getState().project.data
  return findAllReferencesToDataType(
    name,
    data.pous,
    data.configurations.resource.globalVariables,
    data.dataTypes,
    data.globalVariableLists ?? [],
  ).totalReferences
}

async function renameDataType(store: OpenPLCStore, name: string, newName: string): Promise<ApplyResult> {
  const pending = store.getState().datatypeActions.rename(name, newName)
  if (store.getState().pendingDatatypeRename) store.getState().datatypeActions.respondToPendingRename(true)
  return fromResponse(await pending, `data type ${name} not renamed`)
}

function dataTypeCommand(verb: string, args: ParsedArgs): BuiltCommand {
  const [name, newName] = args.positional
  if (verb === 'create') {
    const derivation = pick(DATA_TYPE_KINDS, args.flags.kind)
    if (!name || !derivation) return usage(`openplc datatype create <name> --kind ${DATA_TYPE_KINDS.join('|')}`)
    return built(`Create ${derivation} data type ${name}`, (store) =>
      fromResponse(store.getState().datatypeActions.create({ name, derivation }), `data type ${name} not created`),
    )
  }
  if (verb === 'delete' && name) {
    return built(`Delete data type ${name}`, (store) => {
      if (!store.getState().project.data.dataTypes.some((dataType) => dataType.name === name)) {
        return refuse(`data type ${name} does not exist`)
      }
      const references = dataTypeReferences(store, name)
      if (references > 0) return { ok: false, reason: `${name} is still used in ${references} place(s)` }
      return fromResponse(store.getState().datatypeActions.delete(name), `data type ${name} not deleted`)
    })
  }
  if (verb === 'rename' && name && newName) {
    return built(`Rename data type ${name} to ${newName}, with its references`, (store) =>
      renameDataType(store, name, newName),
    )
  }
  return usage('openplc datatype create|delete|rename ...')
}

async function renameHmi(
  store: OpenPLCStore,
  kind: (typeof HMI_KINDS)[number],
  name: string,
  newName: string,
): Promise<ApplyResult> {
  const pending = store.getState().hmiActions.rename(kind, name, newName)
  if (store.getState().pendingHmiRename) store.getState().hmiActions.respondToPendingRename(true)
  return fromResponse(await pending, `HMI ${kind} ${name} not renamed`)
}

function hmiCommand(verb: string, args: ParsedArgs): BuiltCommand {
  const [kindArg, name, newName] = args.positional
  const kind = pick(HMI_KINDS, kindArg)
  if (!kind || !name) return usage(`openplc hmi create|delete|rename ${HMI_KINDS.join('|')} <name> [<new name>]`)
  if (verb === 'create') {
    return built(`Create HMI ${kind} ${name}`, (store) =>
      fromResponse(store.getState().hmiActions.create(kind, name), `HMI ${kind} ${name} not created`),
    )
  }
  if (verb === 'delete') {
    return built(`Delete HMI ${kind} ${name}`, (store) => {
      const hmi = store.getState().project.data.hmi
      const elements = kind === 'screen' ? hmi?.screens : hmi?.widgets
      if (!elements?.some((element) => element.name === name)) return refuse(`HMI ${kind} ${name} does not exist`)
      return fromResponse(store.getState().hmiActions.delete(kind, name), `HMI ${kind} ${name} not deleted`)
    })
  }
  if (verb === 'rename' && newName) {
    return built(`Rename HMI ${kind} ${name} to ${newName}, with its references`, (store) =>
      renameHmi(store, kind, name, newName),
    )
  }
  return usage(`openplc hmi create|delete|rename ${HMI_KINDS.join('|')} <name> [<new name>]`)
}

/** Builds the change command for `openplc <noun> <verb> ...`, or undefined when the noun is not an element. */
export function buildElementCommand(noun: string, verb: string, args: ParsedArgs): BuiltCommand | undefined {
  switch (noun) {
    case 'pou':
      return pouCommand(verb, args)
    case 'datatype':
      return dataTypeCommand(verb, args)
    case 'hmi':
      return hmiCommand(verb, args)
    default:
      return undefined
  }
}

export const ELEMENT_HELP = [
  `openplc pou create <name> --type ${POU_TYPES.join('|')} --language ${POU_LANGUAGES.join('|')}`,
  'openplc pou delete <name>',
  'openplc pou rename <name> <new name>',
  `openplc datatype create <name> --kind ${DATA_TYPE_KINDS.join('|')}`,
  'openplc datatype delete <name>',
  'openplc datatype rename <name> <new name>',
  `openplc hmi create ${HMI_KINDS.join('|')} <name>`,
  `openplc hmi delete ${HMI_KINDS.join('|')} <name>`,
  `openplc hmi rename ${HMI_KINDS.join('|')} <name> <new name>`,
]
