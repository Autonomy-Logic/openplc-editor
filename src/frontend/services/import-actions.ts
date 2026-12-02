import type { ProjectPort } from '../../middleware/shared/ports/project-port'
import type { OpenPLCStore } from '../store'
import type { OpenProjectResponseData } from '../store/slices/shared/types'
import { buildProjectResponseFromPlcopenParse } from '../utils/PLC/build-plcopen-project-response'
import { parsePlcopenXml } from '../utils/PLC/xml-parser'
import { toast } from '../utils/toast'

/**
 * Pick a PLCopen XML file via the platform port, parse it, and overwrite
 * the currently open project with the result. Equivalent to File →
 * "Import PLCopen XML" (routed through the confirm-overwrite modal).
 */
export async function executeImportPlcopen(
  store: OpenPLCStore,
  projectPort: ProjectPort,
): Promise<{ success: boolean }> {
  const picked = await projectPort.pickPlcopenImportFile()
  if (!picked.success || !picked.content) {
    return { success: false }
  }

  const state = store.getState()

  try {
    const parseResult = parsePlcopenXml(picked.content, { systemLibraries: state.libraries.system })
    const { warnings } = parseResult

    const data: OpenProjectResponseData = {
      ...buildProjectResponseFromPlcopenParse(parseResult, state.project.meta.path),
      aiAssistantEnabled: state.workspace.aiAssistantEnabled,
    }

    state.sharedWorkspaceActions.handleOpenProjectResponse(data)

    if (warnings.length > 0) {
      for (const warning of warnings) {
        console.warn(`[PLCopen import] ${warning}`)
      }
      toast({
        title: 'Project imported',
        description: `Imported with ${warnings.length} warning(s), see console.`,
        variant: 'warn',
      })
    } else {
      toast({
        title: 'Project imported',
        description: 'The PLCopen XML file was imported successfully.',
        variant: 'default',
      })
    }

    return { success: true }
  } catch (err) {
    toast({
      title: 'Error importing PLCopen XML',
      description: err instanceof Error ? err.message : 'Failed to parse the selected file.',
      variant: 'fail',
    })
    return { success: false }
  }
}
