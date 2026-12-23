import type { OpenPLCStore } from '../../store'
import { validateVariableSet } from '../../store/slices/project/validation/variables'
import { newGlobalNameCollision } from '../../store/slices/shared/name-collision'
import { parseIecStringToVariables } from '../../utils/generate-iec-string-to-variables'
import { generateIecVariablesToString } from '../../utils/generate-iec-variables-to-string'
import { getErrorMessage } from '../../utils/get-error-message'
import { parseDataTypeFromText } from '../../utils/PLC/data-type-declarations'
import { parseGlobalVariableListFromText } from '../../utils/PLC/global-variable-list-text-parser'
import { parseTextualPouFromString } from '../../utils/PLC/pou-text-parser'
import { parseSfcBlockFromString, pouRelativePath } from '../../utils/PLC/sfc-pou-text'
import { applyDataTypeText, applyPouText, listProjectFiles } from '../save-actions'
import { applyUpdatingBlocks } from './block-sync'
import {
  misplacedDataTypeComment,
  misplacedGlobalVariableListComment,
  misplacedPouComment,
  misplacedResourceGlobalComment,
  misplacedSfcBlockComment,
} from './comment-places'
import { fbdFileFromText } from './fbd-file'
import { ladderFileFromText } from './ladder-file'
import type { ProjectFileKind, SfcBlockOf } from './project-files'
import { sfcBlockFileFromText } from './sfc-block-file'
import {
  readSfcChartText,
  runtimeDeclaration,
  sfcBlockFrameProblem,
  sfcChartProblems,
  sfcRuntimeDeclarations,
  withRuntimeDeclarationsInPlace,
} from './sfc-file'

export type ApplyResult = { ok: true } | { ok: false; reason: string }

const refuse = (reason: string): ApplyResult => ({ ok: false, reason })

const applyNotes = new WeakMap<OpenPLCStore, string[]>()

/** What the last text applied to `store` could not do as asked, once: the notes are forgotten when read. */
export function takeApplyNotes(store: OpenPLCStore): string[] {
  const notes = applyNotes.get(store) ?? []
  applyNotes.delete(store)
  return notes
}

const HMI_HEADER = /^\s*(?:\{[^}]*\}\s*)*FUNCTION_BLOCK\s+(\w+)/i

/** Checks a POU's declaration text with the editor's own parser and variable rules. */
function checkDeclarations(store: OpenPLCStore, variablesText: string): ApplyResult {
  const state = store.getState()
  try {
    const variables = parseIecStringToVariables(
      variablesText,
      state.project.data.pous,
      state.project.data.dataTypes,
      state.libraries,
    )
    const check = validateVariableSet(variables)
    if (!check.ok) return refuse(check.errors.map((e) => `${e.title}: ${e.message}`).join('; '))
  } catch (error) {
    return refuse(`variable declarations: ${getErrorMessage(error)}`)
  }
  return { ok: true }
}

const GRAPHICAL_PATH = /^pous\/[^/]+\/([^/]+)\.(ld|fbd)$/

/** Converts the agent's Ladder or FBD text to the POU file and loads it as the editor loads a changed file. */
function applyGraphical(store: OpenPLCStore, name: string, language: 'ld' | 'fbd', content: string): ApplyResult {
  const pou = store.getState().project.data.pous.find((p) => p.name === name)
  if (!pou) return refuse(`POU ${name} does not exist`)
  const live = listProjectFiles(store).find((spec) => {
    const match = GRAPHICAL_PATH.exec(spec.path)
    return match?.[1] === name && match[2] === language
  })
  if (!live) return refuse(`POU ${name} has no ${language === 'ld' ? 'Ladder' : 'FBD'} file`)
  const misplaced = misplacedPouComment(content, pou.pouType, language)
  if (misplaced) return refuse(misplaced)
  const fbd = language === 'fbd' ? fbdFileFromText(store, name, pou.pouType, content, live.content) : undefined
  const converted = fbd ?? ladderFileFromText(store, name, pou.pouType, content, live.content)
  if (!converted.ok) return refuse(converted.reason)
  applyNotes.set(store, fbd?.ok ? fbd.notes : [])
  const declarations = checkDeclarations(store, converted.variablesText)
  if (!declarations.ok) return declarations
  return applyPouText(store, name, converted.content).success
    ? { ok: true }
    : refuse(`POU ${name} could not be applied`)
}

function applyPou(store: OpenPLCStore, name: string, content: string): ApplyResult {
  const state = store.getState()
  const pou = state.project.data.pous.find((p) => p.name === name)
  if (!pou) return refuse(`POU ${name} does not exist`)
  const misplaced = misplacedPouComment(content, pou.pouType, pou.body.language)
  if (misplaced) return refuse(misplaced)
  let parsed
  try {
    parsed = parseTextualPouFromString(content, pou.body.language, pou.pouType)
  } catch (error) {
    return refuse(getErrorMessage(error))
  }
  if (parsed.name !== name) {
    return refuse(`the file declares ${parsed.name}, not ${name}; rename a POU with 'openplc pou rename'`)
  }
  const declarations = checkDeclarations(store, parsed.variablesText ?? '')
  if (!declarations.ok) return declarations
  return applyPouText(store, name, content).success ? { ok: true } : refuse(`POU ${name} could not be applied`)
}

/** The 1-based line of `content` that the trimmed `body` starts on. */
function bodyLine(content: string, body: string): number {
  const at = body === '' ? -1 : content.indexOf(body)
  return at === -1 ? 1 : content.slice(0, at).split('\n').length
}

/**
 * Checks an SFC POU file (declarations, then the chart) with the editor's parsers and chart rules, and loads it as
 * the editor loads a changed file. Runtime variables the declarations leave out are declared, as the chart editor
 * declares them.
 */
function applySfcPou(store: OpenPLCStore, name: string, content: string): ApplyResult {
  const state = store.getState()
  const pou = state.project.data.pous.find((p) => p.name === name)
  if (!pou) return refuse(`POU ${name} does not exist`)
  const misplaced = misplacedPouComment(content, pou.pouType, 'sfc')
  if (misplaced) return refuse(misplaced)
  let parsed
  try {
    parsed = parseTextualPouFromString(content, 'st', pou.pouType)
  } catch (error) {
    return refuse(getErrorMessage(error))
  }
  if (parsed.name !== name) {
    return refuse(`the file declares ${parsed.name}, not ${name}; rename a POU with 'openplc pou rename'`)
  }
  const body = typeof parsed.body.value === 'string' ? parsed.body.value : ''
  const read = readSfcChartText(body, bodyLine(content, body))
  if (!read.ok) return refuse(read.reason)
  const blocks = state.sfcBlocks.filter((block) => block.pou === name)
  const problems = sfcChartProblems(read.text, blocks)
  if (problems.length > 0) return refuse(problems.join('; '))
  const declarations = checkDeclarations(store, parsed.variablesText ?? '')
  if (!declarations.ok) return declarations
  const actionBlocks = blocks.filter((block) => block.kind === 'action').map((block) => block.name)
  const runtime = sfcRuntimeDeclarations(parsed.interface?.variables ?? [], read.text.chart, actionBlocks)
  if (runtime.problems.length > 0) return refuse(runtime.problems.join('; '))
  // A runtime variable left out that the POU already declares stays where it is, as in the chart editor.
  const live = pou.variablesText ?? generateIecVariablesToString(pou.interface?.variables ?? [])
  const kept = withRuntimeDeclarationsInPlace(content, bodyLine(content, body), live, runtime.missing)
  if (!applyPouText(store, name, kept.content).success) return refuse(`POU ${name} could not be applied`)
  const added = runtime.missing.filter((variable) => !kept.restored.includes(variable.name)).map(runtimeDeclaration)
  if (added.length > 0) applyNotes.set(store, [`declared the chart's runtime variables ${added.join(' ')}`])
  return { ok: true }
}

/**
 * Checks the file of an SFC action or transition block (frame, then body) and loads it as the editor loads it. A
 * Ladder or FBD body is converted from its text form against the live diagram.
 */
function applySfcBlock(store: OpenPLCStore, name: string, block: SfcBlockOf, content: string): ApplyResult {
  const registered = store.getState().sfcBlocks.find((candidate) => candidate.name === name)
  if (!registered || registered.pou !== block.parent) return refuse(`${name} is not a block of ${block.parent}`)
  const misplaced = misplacedSfcBlockComment(content, registered.kind)
  if (misplaced) return refuse(misplaced)
  const frame = sfcBlockFrameProblem(content, registered)
  if (frame) return refuse(frame)
  if (registered.language === 'ld' || registered.language === 'fbd') {
    const pou = store.getState().project.data.pous.find((candidate) => candidate.name === name)
    const path = pou ? pouRelativePath(pou, store.getState().project.data.pous, store.getState().sfcBlocks) : ''
    const live = listProjectFiles(store).find((spec) => spec.path === path)
    if (!live) return refuse(`${name} has no saved file`)
    const converted = sfcBlockFileFromText(store, registered, content, live.content)
    if (!converted.ok) return refuse(converted.reason)
    applyNotes.set(store, converted.notes)
    return applyPouText(store, name, converted.content).success ? { ok: true } : refuse(`${name} could not be applied`)
  }
  try {
    parseSfcBlockFromString(content, registered.language)
  } catch (error) {
    return refuse(getErrorMessage(error))
  }
  return applyPouText(store, name, content).success ? { ok: true } : refuse(`${name} could not be applied`)
}

function applyDataType(store: OpenPLCStore, name: string, content: string): ApplyResult {
  const parsed = parseDataTypeFromText(content, name)
  if (!parsed.dataType) return refuse(parsed.error ?? `data type ${name} does not parse`)
  const misplaced = misplacedDataTypeComment(content)
  if (misplaced) return refuse(misplaced)
  const state = store.getState()
  if (state.project.data.dataTypes.some((dataType) => dataType.name === name)) {
    return applyDataTypeText(store, name, content).success
      ? { ok: true }
      : refuse(`data type ${name} could not be applied`)
  }
  const unparsed = state.unparsedDataTypeFiles.find((file) => file.relativePath === `datatypes/${name}.dt`)
  if (!unparsed) return refuse(`data type ${name} does not exist`)
  const created = state.projectActions.createDatatype({ data: parsed.dataType })
  if (!created.ok) return refuse(created.message ?? `data type ${name} could not be created`)
  state.projectActions.removeUnparsedDataTypeFile(unparsed.relativePath)
  state.projectActions.regenerateDatatypeText(name)
  return { ok: true }
}

function applyHmi(store: OpenPLCStore, element: 'screen' | 'widget', name: string, content: string): ApplyResult {
  const declared = HMI_HEADER.exec(content)?.[1]
  if (!declared) return refuse(`an HMI ${element} must be a FUNCTION_BLOCK`)
  if (declared !== name) {
    return refuse(`the file declares ${declared}, not ${name}; rename with 'openplc hmi rename'`)
  }
  store.getState().projectActions.updateHmiSource(element, name, content)
  return { ok: true }
}

function applyResourceGlobals(store: OpenPLCStore, content: string): ApplyResult {
  let variables
  try {
    variables = parseIecStringToVariables(content)
  } catch (error) {
    return refuse(getErrorMessage(error))
  }
  const check = validateVariableSet(variables)
  if (!check.ok) return refuse(check.errors.map((e) => `${e.title}: ${e.message}`).join('; '))
  const misplaced = misplacedResourceGlobalComment(content)
  if (misplaced) return refuse(misplaced)
  const collision = newGlobalNameCollision(
    store.getState(),
    variables.map((variable) => variable.name),
  )
  if (collision) return refuse(collision)
  const response = store.getState().projectActions.setGlobalVariables({ variables })
  return response.ok ? { ok: true } : refuse(response.message ?? response.title ?? 'global variables not applied')
}

function applyGlobalVariableList(store: OpenPLCStore, name: string, content: string): ApplyResult {
  const parsed = parseGlobalVariableListFromText(content, name)
  if (!parsed.globalVariableList) return refuse(parsed.error ?? `global variable list ${name} does not parse`)
  const misplaced = misplacedGlobalVariableListComment(content)
  if (misplaced) return refuse(misplaced)
  const actions = store.getState().projectActions
  actions.updateGlobalVariableList(name, parsed.globalVariableList.variables)
  actions.updateGlobalVariableListQualifier(name, parsed.globalVariableList.qualifier)
  actions.regenerateGlobalVariableListText(name)
  return { ok: true }
}

type PouFileKind = Extract<ProjectFileKind, { kind: 'pou' }>

/** Applies a POU's text with the parser of its kind: an SFC block, an SFC chart, a Ladder or FBD diagram, or text. */
function applyPouKind(store: OpenPLCStore, kind: PouFileKind, content: string): ApplyResult {
  if (kind.sfcBlock) return applySfcBlock(store, kind.name, kind.sfcBlock, content)
  if (kind.language === 'sfc') return applySfcPou(store, kind.name, content)
  if (kind.language === 'ld' || kind.language === 'fbd') return applyGraphical(store, kind.name, kind.language, content)
  return applyPou(store, kind.name, content)
}

/** Validates the agent's text for a code file with the editor's own parsers and applies it to `store`. */
export function applyCodeText(store: OpenPLCStore, kind: ProjectFileKind, content: string): ApplyResult {
  switch (kind.kind) {
    case 'pou': {
      if (!kind.editable) {
        const what = kind.sfcBlock ? `${kind.sfcBlock.kind} blocks` : 'POUs'
        return refuse(`${kind.language.toUpperCase()} ${what} are read-only for now`)
      }
      const pou = kind
      applyNotes.delete(store)
      const { result, notes } = applyUpdatingBlocks(store, pou.name, () => applyPouKind(store, pou, content))
      if (notes.length > 0) applyNotes.set(store, [...(applyNotes.get(store) ?? []), ...notes])
      return result
    }
    case 'data-type':
      return applyDataType(store, kind.name, content)
    case 'hmi':
      return applyHmi(store, kind.element, kind.name, content)
    case 'resource-globals':
      return applyResourceGlobals(store, content)
    case 'global-variable-list':
      return applyGlobalVariableList(store, kind.name, content)
    case 'config':
      return refuse('configuration files change only through openplc commands')
    default: {
      const unreachable: never = kind
      return unreachable
    }
  }
}
