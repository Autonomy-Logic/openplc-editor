/**
 * Give a project a home.
 *
 * This exists because of the state a retrieved project starts in: it lives in a
 * scratch directory, so a user-initiated Save is refused and told to use Save
 * As instead. Without this, that message points nowhere and the project can
 * never be saved at all -- the refusal would be a dead end rather than a
 * redirection.
 *
 * It is not retrieval-specific. Any project can be written somewhere else, and
 * the retrieved case is simply the one where it is not optional.
 */

import type { PlatformCapabilities } from '../../middleware/shared/ports/platform-capabilities'
import type { ProjectPort, WriteProjectFiles } from '../../middleware/shared/ports/project-port'
import type { OpenPLCStore } from '../store'
import { flushFlowWriteBacks } from '../store/slices/shared/flow-writeback'
import { toast } from '../utils/toast'
import { buildAllProjectFileContents, flushGlobalVariableListDrafts } from './save-actions'

export interface SaveProjectAsResult {
  success: boolean
  /** Where it went. Absent when the user cancelled or the write failed. */
  projectPath?: string
  /** True when the user closed the picker without choosing. Not a failure. */
  cancelled?: boolean
}

/**
 * Ask for a destination, write the project there, and adopt it as the
 * project's location.
 *
 * The order matters: the destination is only adopted once the write has
 * actually succeeded. Setting the path first and writing second would leave a
 * project pointing at a directory that does not contain it if the write failed
 * -- and, for a retrieved project, would clear the very flag that is protecting
 * it from a save that goes nowhere.
 */
export async function executeSaveProjectAs(
  store: OpenPLCStore,
  projectPort: ProjectPort,
  _capabilities: PlatformCapabilities,
): Promise<SaveProjectAsResult> {
  if (!projectPort.pickPath) {
    toast({
      title: 'Save As is not available here',
      description: 'This platform cannot choose a folder to save into.',
      variant: 'fail',
    })
    return { success: false }
  }

  const picked = await projectPort.pickPath()
  if (!picked.success || !picked.path) {
    // Cancelling is an ordinary outcome and says nothing to the user.
    if (picked.error) {
      toast({ title: picked.error.title, description: picked.error.description, variant: 'fail' })
      return { success: false }
    }
    return { success: false, cancelled: true }
  }

  // Flush pending editor buffers before reading the project, exactly as the
  // ordinary save does. `buildAllProjectFileContents` reads the store as it
  // stands, so without this a graphical edit still inside its debounce window,
  // or a global variable list still in its text buffer, would be written out in
  // its pre-edit state -- and Save As would then adopt the destination and
  // report success for content the user can see is not what they have.
  const staleFlows = flushFlowWriteBacks(store.getState)
  flushGlobalVariableListDrafts(store)

  const state = store.getState()
  const contents = buildAllProjectFileContents(store)

  // Nothing to delete: this is a fresh destination, and carrying deletions
  // from the old location would remove files there that were never copied.
  const files = writeProjectFilesFromContents(contents, picked.path)

  if (staleFlows.length > 0) {
    // Same rule the ordinary save applies: a flow that failed validation keeps
    // its pre-edit body, so writing it and calling the project saved would be a
    // lie about work the user can see on screen.
    toast({
      title: 'Some diagrams could not be saved',
      description: 'Fix the reported diagram errors, then try Save As again.',
      variant: 'fail',
    })
    return { success: false }
  }

  const written = await projectPort.saveProject(files)
  if (!written.success) {
    toast({
      title: 'Could not save the project there',
      description: written.error ?? 'The files could not be written to that folder.',
      variant: 'fail',
    })
    return { success: false }
  }

  // The ESI repository is not among the files above; it is copied before the destination is adopted.
  const previousPath = state.project.meta.path
  if (projectPort.copyEsiRepository && previousPath && previousPath !== picked.path) {
    try {
      await projectPort.copyEsiRepository(previousPath, picked.path)
    } catch (error) {
      toast({
        title: 'Could not save the project there',
        description: `The EtherCAT ESI files could not be copied: ${error instanceof Error ? error.message : String(error)}`,
        variant: 'fail',
      })
      return { success: false }
    }
  }

  // Adopt the new location only now. A project that has one is no longer
  // ephemeral, so an ordinary Save works from here on.
  state.projectActions.updateMetaPath(picked.path)
  state.workspaceActions.setIsEphemeralProject(false)
  // And onto the recent list. Opening a project tracks it as a side effect of
  // reading it; this is the one flow that gives a project a location without a
  // read, and it is how a retrieved project — untracked while it sits in
  // scratch — becomes one the user keeps.
  //
  // Best effort, and deliberately not awaited into the success path: the files
  // are already written and the project has already adopted its new location by
  // this point, so a bookkeeping failure must not cost the user the toast that
  // tells them the save worked. Both call sites use `void`, so a rejection here
  // would have been an unhandled one.
  void projectPort.trackRecentProject?.(picked.path)?.catch(() => {
    // Nothing to tell the user: the save succeeded, and the row reappears the
    // next time they open the project.
  })

  toast({
    title: 'Project saved',
    description: `Saved to ${picked.path}.`,
    variant: 'default',
  })
  return { success: true, projectPath: picked.path }
}

/** Every file of the open project, with its pending deletions, as a save to its current path writes them. */
export function buildWriteProjectFiles(store: OpenPLCStore): WriteProjectFiles {
  const state = store.getState()
  return writeProjectFilesFromContents(
    buildAllProjectFileContents(store),
    state.project.meta.path,
    state.pendingDeletions,
  )
}

/**
 * A project's files, by relative path, in the shape a platform writes. `deletions` are dropped when this same write
 * names the path, compared ignoring case for case-folding filesystems.
 */
export function writeProjectFilesFromContents(
  contents: Record<string, string>,
  projectPath: string,
  deletions: readonly string[] = [],
): WriteProjectFiles {
  const written = new Set(Object.keys(contents).map((p) => p.toLowerCase()))
  return {
    projectPath,
    projectJson: contents['project.json'] ?? '',
    deviceConfig: contents['devices/configuration.json'],
    pinMapping: contents['devices/pin-mapping.json'],
    libraryManifest: contents['library.json'],
    pouFiles: toEntries(contents, 'pous/'),
    serverFiles: toEntries(contents, 'devices/servers/'),
    remoteDeviceFiles: toEntries(contents, 'devices/remote/'),
    dataTypeFiles: toEntries(contents, 'datatypes/'),
    hmiFiles: toEntries(contents, 'hmi/'),
    deletions: [...new Set(deletions)].filter((p) => !written.has(p.toLowerCase())),
  }
}

/** The entries under one directory prefix, as the write shape expects. */
function toEntries(contents: Record<string, string>, prefix: string) {
  return Object.entries(contents)
    .filter(([path]) => path.startsWith(prefix))
    .map(([relativePath, content]) => ({ relativePath, content }))
}
