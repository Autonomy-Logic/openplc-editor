import { classifyHmiPath } from '../../../middleware/shared/utils/hmi/project-files'
import type { OpenPLCStore } from '../../store'
import { generateIecVariablesToString } from '../../utils/generate-iec-variables-to-string'
import { serializeGlobalVariableListToText } from '../../utils/PLC/global-variable-list-serializer'
import { listProjectFiles, type ProjectFileSpec } from '../save-actions'
import { fbdFileText } from './fbd-file'
import { ladderFileText } from './ladder-file'

/** Languages whose POU files the agent edits as text; Ladder through its text form, FBD waits for its own. */
export const TEXTUAL_POU_LANGUAGES: ReadonlySet<string> = new Set(['st', 'il', 'python', 'cpp', 'ld', 'fbd'])

/** What a project file holds, as far as the agent shell is concerned. */
export type ProjectFileKind =
  | { kind: 'pou'; name: string; language: string; editable: boolean }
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

const POU_PATH = /^pous\/[^/]+\/([^/]+)\.[a-z]+$/
const DATA_TYPE_PATH = /^datatypes\/([^/]+)\.dt$/

function kindOf(spec: ProjectFileSpec, store: OpenPLCStore): ProjectFileKind {
  if (spec.category === 'pou') {
    const name = POU_PATH.exec(spec.path)?.[1] ?? ''
    const pou = store.getState().project.data.pous.find((p) => p.name === name)
    const language = pou?.body.language ?? ''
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

/** What the agent reads for a file: a Ladder or FBD POU as its text form, everything else as saved. */
function shownContent(store: OpenPLCStore, spec: ProjectFileSpec, kind: ProjectFileKind): string {
  if (kind.kind !== 'pou' || (kind.language !== 'ld' && kind.language !== 'fbd')) return spec.content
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
  for (const spec of listProjectFiles(store)) {
    const kind = kindOf(spec, store)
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
