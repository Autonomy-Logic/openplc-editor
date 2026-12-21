import { classifyHmiPath } from '../../../middleware/shared/utils/hmi/project-files'
import type { OpenPLCStore } from '../../store'
import { generateIecVariablesToString } from '../../utils/generate-iec-variables-to-string'
import { serializeGlobalVariableListToText } from '../../utils/PLC/global-variable-list-serializer'
import { pouRelativePath } from '../../utils/PLC/sfc-pou-text'
import { listProjectFiles, type ProjectFileSpec } from '../save-actions'
import { fbdFileText } from './fbd-file'
import { ladderFileText } from './ladder-file'
import { sfcBlockFileText } from './sfc-block-file'

/** Languages whose POU files the agent edits as text; Ladder and FBD through their text forms, SFC as saved. */
export const TEXTUAL_POU_LANGUAGES: ReadonlySet<string> = new Set(['st', 'il', 'python', 'cpp', 'ld', 'fbd', 'sfc'])

/** Languages of the SFC action and transition blocks the agent edits as text; Ladder and FBD through their text forms. */
const TEXTUAL_SFC_BLOCK_LANGUAGES: ReadonlySet<string> = new Set(['st', 'il', 'ld', 'fbd'])

/** The SFC POU an action or transition block belongs to, and which of the two it is. */
export interface SfcBlockOf {
  parent: string
  kind: 'action' | 'transition'
}

/** What a project file holds, as far as the agent shell is concerned. */
export type ProjectFileKind =
  | { kind: 'pou'; name: string; language: string; editable: boolean; sfcBlock?: SfcBlockOf }
  | { kind: 'data-type'; name: string }
  | { kind: 'hmi'; element: 'screen' | 'widget'; name: string }
  | { kind: 'resource-globals' }
  | { kind: 'global-variable-list'; name: string }
  | { kind: 'config' }

export interface ProjectFile {
  path: string
  content: string
  kind: ProjectFileKind
  /** The file as saved, when the agent reads another form of it (a Ladder POU's diagram JSON). */
  saved?: string
}

const DATA_TYPE_PATH = /^datatypes\/([^/]+)\.dt$/

/** Each POU's file path, as the save writes it, to its name. */
function pouPaths(store: OpenPLCStore): Map<string, string> {
  const { project, sfcBlocks } = store.getState()
  const pous = project.data.pous
  return new Map(pous.map((pou) => [pouRelativePath(pou, pous, sfcBlocks), pou.name]))
}

function kindOf(spec: ProjectFileSpec, store: OpenPLCStore, paths: ReadonlyMap<string, string>): ProjectFileKind {
  if (spec.category === 'pou') {
    const name = paths.get(spec.path) ?? ''
    const state = store.getState()
    const pou = state.project.data.pous.find((p) => p.name === name)
    const language = pou?.body.language ?? ''
    const block = state.sfcBlocks.find((candidate) => candidate.name === name)
    if (block) {
      const sfcBlock: SfcBlockOf = { parent: block.pou, kind: block.kind }
      return { kind: 'pou', name, language, editable: TEXTUAL_SFC_BLOCK_LANGUAGES.has(language), sfcBlock }
    }
    return { kind: 'pou', name, language, editable: TEXTUAL_POU_LANGUAGES.has(language) }
  }
  if (spec.category === 'data-type') {
    return { kind: 'data-type', name: DATA_TYPE_PATH.exec(spec.path)?.[1] ?? '' }
  }
  if (spec.category === 'hmi') {
    const hmi = classifyHmiPath(spec.path)
    if (hmi && hmi.kind !== 'settings') return { kind: 'hmi', element: hmi.kind, name: hmi.name }
  }
  return { kind: 'config' }
}

const DIAGRAM_LANGUAGES = ['ld', 'fbd'] as const

/** What the agent reads for a file: a Ladder or FBD POU or block as its text form, everything else as saved. */
function shownContent(store: OpenPLCStore, spec: ProjectFileSpec, kind: ProjectFileKind): string {
  if (kind.kind !== 'pou') return spec.content
  const language = DIAGRAM_LANGUAGES.find((candidate) => candidate === kind.language)
  if (language === undefined) return spec.content
  if (kind.sfcBlock) {
    const block = { kind: kind.sfcBlock.kind, name: kind.name, language, pou: kind.sfcBlock.parent }
    return sfcBlockFileText(store, block, spec.content)
  }
  const pou = store.getState().project.data.pous.find((p) => p.name === kind.name)
  if (!pou) return spec.content
  return kind.language === 'ld'
    ? ladderFileText(store, kind.name, pou.pouType, spec.content)
    : fbdFileText(store, pou.pouType, spec.content)
}

/** Text views of declarations kept inside project.json; edited like code, saved through project.json. */
export const RESOURCE_GLOBALS_PATH = 'globals/Resource.var'
export const globalVariableListPath = (name: string): string => `globals/${name}.gvl`

/**
 * Every file of the store's project, keyed by its path relative to the project root, plus the text
 * views of the global variables.
 */
export function snapshotProject(store: OpenPLCStore): Map<string, ProjectFile> {
  const files = new Map<string, ProjectFile>()
  const paths = pouPaths(store)
  for (const spec of listProjectFiles(store)) {
    const kind = kindOf(spec, store, paths)
    const content = shownContent(store, spec, kind)
    files.set(spec.path, {
      path: spec.path,
      content,
      kind,
      ...(content === spec.content ? {} : { saved: spec.content }),
    })
  }
  const data = store.getState().project.data
  files.set(RESOURCE_GLOBALS_PATH, {
    path: RESOURCE_GLOBALS_PATH,
    content: generateIecVariablesToString(data.configurations.resource.globalVariables),
    kind: { kind: 'resource-globals' },
  })
  for (const list of data.globalVariableLists ?? []) {
    const path = globalVariableListPath(list.name)
    files.set(path, {
      path,
      content: serializeGlobalVariableListToText(list),
      kind: { kind: 'global-variable-list', name: list.name },
    })
  }
  return files
}

/** True when the agent may change the file's content as text. */
export const isTextEditable = (kind: ProjectFileKind): boolean =>
  kind.kind !== 'config' && (kind.kind !== 'pou' || kind.editable)
