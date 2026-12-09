import { PROJECT_OPEN_REFUSED_TITLE, type RawProjectFiles } from '../../../middleware/shared/ports/project-port'
import { type ParsedProjectData, parseRawProjectFiles } from './parse-project-files'
import { ProjectRefusedError } from './project-refused-error'

/** What an open gets from the project files: the parsed project, or the fail response of a refused project. */
export type ProjectOpenOutcome =
  | { success: true; data: ParsedProjectData }
  | { success: false; error: { title: string; description: string } }

/** Parses a project for an open, turning a `ProjectRefusedError` into the open's fail response; other errors propagate. */
export function openRawProjectFiles(raw: NonNullable<RawProjectFiles['data']>): ProjectOpenOutcome {
  try {
    return { success: true, data: parseRawProjectFiles(raw) }
  } catch (error) {
    if (!(error instanceof ProjectRefusedError)) throw error
    return { success: false, error: { title: PROJECT_OPEN_REFUSED_TITLE, description: error.message } }
  }
}
