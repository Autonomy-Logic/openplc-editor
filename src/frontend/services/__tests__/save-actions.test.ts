/** Drives a real store; a flow that fails schema validation keeps a stale `pou.body.value`. */

import CONFIGURATOR_SCREEN from '../../../__fixtures__/weidmuller-screens/io-configurator.json'
import MAPPING_SCREEN from '../../../__fixtures__/weidmuller-screens/io-mapping.json'
import type { EdgeSessionState } from '../../../middleware/shared/ports/edge-account-port'
import type { PlatformCapabilities } from '../../../middleware/shared/ports/platform-capabilities'
import type { ProjectPort } from '../../../middleware/shared/ports/project-port'
import type { BoardInfo } from '../../../middleware/shared/ports/types'
import type { OpenPLCStore } from '../../store'
import type { LadderFlowType } from '../../store/slices/ladder'
import { createTestStore } from '../../store/testing'
import { getMemoryState } from '../../utils/toast'
import { hasSaveWaitingForSignIn, resetResumeSaveForTests } from '../resume-save-after-sign-in'
import {
  buildAllProjectFileContentsPure,
  executeSaveActiveFile,
  executeSaveFile,
  executeSaveProject,
  reloadFileFromDisk,
  reloadPouFromDisk,
} from '../save-actions'

// hasEdgeAccount is explicit: omitting it would silently route a future case down the wrong branch.
const capabilities = { isNativeApplication: true, hasEdgeAccount: true } as PlatformCapabilities

const lastToast = () => getMemoryState().toasts[0]

let store: OpenPLCStore

beforeEach(() => {
  store = createTestStore()
})

function makeProjectPort(): ProjectPort {
  return {
    saveProject: vi.fn().mockResolvedValue({ success: true }),
    saveFile: vi.fn().mockResolvedValue({ success: true }),
    readFileContent: vi.fn().mockResolvedValue({ success: false }),
    // What Save As asks for when a cloud write falls back to disk.
    pickPath: vi.fn().mockResolvedValue({ success: true, path: '/local/copy' }),
    trackRecentProject: vi.fn().mockResolvedValue({ success: true }),
  } as unknown as ProjectPort
}

/** A session that is alive as far as the renewal layer knows — the write is what says otherwise. */
function liveSession(): EdgeSessionState {
  return {
    isExpired: () => false,
    isAbsent: () => false,
    onExpired: () => () => undefined,
    onRestored: () => () => undefined,
    markRestored: () => undefined,
  }
}

function createLadderPou(name: string) {
  const state = store.getState()
  state.pouActions.create({ type: 'program', name, language: 'ld' })
  state.ladderFlowActions.startLadderRung({
    editorName: name,
    rungId: `rung_${name}_1`,
    defaultBounds: [300, 100],
    reactFlowViewport: [300, 100],
  })
  state.ladderFlowActions.setFlowUpdated({ editorName: name, updated: true })
}

/** Drop `defaultBounds` / `reactFlowViewport` so the flow fails the zod guard. */
function corruptFlow(name: string) {
  const flow = store.getState().ladderFlows.find((f) => f.name === name)
  store.getState().ladderFlowActions.addLadderFlow({
    name,
    updated: true,
    rungs: (flow?.rungs ?? []).map((rung) => ({ id: rung.id, comment: '', nodes: [], edges: [] })),
  } as unknown as LadderFlowType)
  store.getState().ladderFlowActions.setFlowUpdated({ editorName: name, updated: true })
}

const flowUpdated = (name: string) => store.getState().ladderFlows.find((f) => f.name === name)?.updated
const fileSaved = (name: string) => store.getState().files[name]?.saved

describe('save-actions', () => {
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warn.mockRestore()
  })

  /**
   * Ctrl+S on the start screen ran a real save. `editor.meta.name` is the
   * literal string 'available' while nothing is open — the union's "no editor"
   * case carries it as a placeholder — so the emptiness check passed and the
   * save went looking for a file by that name, reporting
   * `File "available" not found` on a screen with no project at all.
   */
  describe('executeSaveActiveFile', () => {
    it('says nothing at all on the start screen, where there is no project', async () => {
      store.getState().projectActions.updateMetaPath('')
      const before = getMemoryState().toasts.length

      const result = await executeSaveActiveFile(store, makeProjectPort(), capabilities)

      expect(result.success).toBe(false)
      // A stray keystroke is not a failed save: no toast, and nothing attempted.
      expect(getMemoryState().toasts.length).toBe(before)
    })

    it('does not mistake the placeholder editor for an open file', async () => {
      store.getState().projectActions.updateMetaPath('/some/project')
      const projectPort = makeProjectPort()

      const result = await executeSaveActiveFile(store, projectPort, capabilities)

      expect(result.success).toBe(false)
      expect(lastToast()).toMatchObject({ title: 'No file open' })
      // The old code reached the write and failed on a file called "available".
      expect(projectPort.saveFile).not.toHaveBeenCalled()
    })
  })

  describe('executeSaveProject', () => {
    // A retrieved project's scratch location isn't real; reporting success there would be a lie.
    describe('a project retrieved from a device', () => {
      it('refuses a user save and says what to do instead', async () => {
        store.getState().workspaceActions.setIsEphemeralProject(true)
        const projectPort = makeProjectPort()

        const result = await executeSaveProject(store, projectPort, capabilities)

        expect(result.success).toBe(false)
        expect(projectPort.saveProject).not.toHaveBeenCalled()
        expect(lastToast()).toMatchObject({ title: 'This project has no location yet' })
      })

      it('still lets the build flush the project to disk', async () => {
        // The compiler reads its source from disk, so refusing this would stop it compiling.
        store.getState().workspaceActions.setIsEphemeralProject(true)
        const projectPort = makeProjectPort()

        const result = await executeSaveProject(store, projectPort, capabilities, 'pre-build')

        expect(result.success).toBe(true)
        expect(projectPort.saveProject).toHaveBeenCalled()
      })

      it('leaves an ordinary project untouched', async () => {
        const projectPort = makeProjectPort()
        const result = await executeSaveProject(store, projectPort, capabilities)
        expect(result.success).toBe(true)
        expect(projectPort.saveProject).toHaveBeenCalled()
      })
    })

    // A partner session that turned the pre-build save off: every write reaches the partner's save callback (DOPE-675).
    describe('a session with autoSaveOnBuild off', () => {
      beforeEach(() => {
        store.getState().workspaceActions.setAutoSaveOnBuild(false)
      })

      it('flushes pending edits for the build but writes nothing and marks nothing saved', async () => {
        createLadderPou('AutoSaveOff')
        store.getState().fileActions.updateFile({ name: 'AutoSaveOff', saved: false })
        const projectPort = makeProjectPort()

        const result = await executeSaveProject(store, projectPort, capabilities, 'pre-build')

        expect(result.success).toBe(true)
        expect(projectPort.saveProject).not.toHaveBeenCalled()
        // The compile reads the store, so the flow must have reached the POU body.
        const pou = store.getState().project.data.pous.find((p) => p.name === 'AutoSaveOff')
        expect(pou?.body).toMatchObject({ language: 'ld', value: { rungs: [{ id: 'rung_AutoSaveOff_1' }] } })
        expect(fileSaved('AutoSaveOff')).toBe(false)
      })

      it('refuses the build when a flow is invalid, as the save would', async () => {
        createLadderPou('AutoSaveOffBroken')
        corruptFlow('AutoSaveOffBroken')
        const projectPort = makeProjectPort()

        const result = await executeSaveProject(store, projectPort, capabilities, 'pre-build')

        expect(result.success).toBe(false)
        expect(projectPort.saveProject).not.toHaveBeenCalled()
        expect(lastToast()).toMatchObject({ title: 'Some changes are invalid' })
      })

      it('still writes a save the user asked for', async () => {
        const projectPort = makeProjectPort()

        const result = await executeSaveProject(store, projectPort, capabilities)

        expect(result.success).toBe(true)
        expect(projectPort.saveProject).toHaveBeenCalled()
      })

      it('writes before a build once the flag is back on', async () => {
        store.getState().workspaceActions.setAutoSaveOnBuild(true)
        const projectPort = makeProjectPort()

        const result = await executeSaveProject(store, projectPort, capabilities, 'pre-build')

        expect(result.success).toBe(true)
        expect(projectPort.saveProject).toHaveBeenCalled()
      })
    })

    // The write's own response says why it failed; the queue doesn't depend on renewal-layer expiry state.
    describe('a cloud write that did not land', () => {
      beforeEach(() => {
        resetResumeSaveForTests(liveSession())
      })

      afterEach(() => {
        resetResumeSaveForTests()
      })

      it('queues the save for sign-in when the write says the session is gone', async () => {
        const projectPort = makeProjectPort()
        vi.mocked(projectPort.saveProject).mockResolvedValue({ success: false, reason: 'signed-out' })

        const result = await executeSaveProject(store, projectPort, capabilities)

        expect(result.success).toBe(false)
        expect(hasSaveWaitingForSignIn()).toBe(true)
        expect(projectPort.pickPath).not.toHaveBeenCalled()
        expect(lastToast()).toMatchObject({ title: 'Not saved — your session ended', variant: 'fail' })
      })

      it('falls back to Save As on the desktop when Autonomy Edge cannot be reached', async () => {
        const projectPort = makeProjectPort()
        vi.mocked(projectPort.saveProject)
          .mockResolvedValueOnce({ success: false, reason: 'unreachable' })
          .mockResolvedValue({ success: true })

        const result = await executeSaveProject(store, projectPort, { ...capabilities, hasLocalFilesystem: true })

        expect(result.success).toBe(true)
        expect(projectPort.pickPath).toHaveBeenCalled()
        // The second write is the local copy, and the project now lives there.
        expect(vi.mocked(projectPort.saveProject).mock.calls[1][0].projectPath).toBe('/local/copy')
        expect(store.getState().project.meta.path).toBe('/local/copy')
        expect(hasSaveWaitingForSignIn()).toBe(false)
      })

      it('reports the failure on the web, which has no disk to fall back to', async () => {
        const projectPort = makeProjectPort()
        vi.mocked(projectPort.saveProject).mockResolvedValue({
          success: false,
          reason: 'unreachable',
          error: 'offline',
        })

        const result = await executeSaveProject(store, projectPort, { ...capabilities, hasLocalFilesystem: false })

        expect(result.success).toBe(false)
        expect(projectPort.pickPath).not.toHaveBeenCalled()
        expect(lastToast()).toMatchObject({ title: 'Error in the save request!', description: 'offline' })
      })

      it('reports a cancelled Save As as an unsaved project', async () => {
        const projectPort = makeProjectPort()
        vi.mocked(projectPort.saveProject).mockResolvedValue({ success: false, reason: 'unreachable' })
        vi.mocked(projectPort.pickPath).mockResolvedValue({ success: false })

        const result = await executeSaveProject(store, projectPort, { ...capabilities, hasLocalFilesystem: true })

        expect(result.success).toBe(false)
        expect(store.getState().workspace.editingState).toBe('unsaved')
      })
    })

    it('reports success and clears the updated flag for a valid flow', async () => {
      createLadderPou('ValidPou')

      const result = await executeSaveProject(store, makeProjectPort(), capabilities)

      expect(result.success).toBe(true)
      expect(flowUpdated('ValidPou')).toBe(false)
    })

    it('does not report a POU as saved when its flow fails validation', async () => {
      createLadderPou('BrokenPou')
      corruptFlow('BrokenPou')

      const result = await executeSaveProject(store, makeProjectPort(), capabilities)

      expect(result.success).toBe(false)
      // Keeping `updated` set is what lets a later edit retry the write-back.
      expect(flowUpdated('BrokenPou')).toBe(true)
      expect(fileSaved('BrokenPou')).toBe(false)
      expect(lastToast()).toMatchObject({ title: 'Some changes were not saved', variant: 'fail' })
    })

    it('still saves the valid POUs alongside a failing one', async () => {
      createLadderPou('GoodPou')
      createLadderPou('BadPou')
      corruptFlow('BadPou')

      const projectPort = makeProjectPort()
      const result = await executeSaveProject(store, projectPort, capabilities)

      expect(result.success).toBe(false)
      expect(projectPort.saveProject).toHaveBeenCalled()
      expect(flowUpdated('GoodPou')).toBe(false)
      expect(fileSaved('GoodPou')).toBe(true)
    })

    it('stops blocking saves once the POU behind an invalid flow is deleted', async () => {
      createLadderPou('Doomed')
      corruptFlow('Doomed')
      createLadderPou('Healthy')

      expect((await executeSaveProject(store, makeProjectPort(), capabilities)).success).toBe(false)

      // Deleting the POU leaves the flow behind — the save must stop reporting it.
      store.getState().pouActions.delete('Doomed')

      const result = await executeSaveProject(store, makeProjectPort(), capabilities)

      expect(result.success).toBe(true)
      expect(fileSaved('Healthy')).toBe(true)
    })

    describe('HMI persistence', () => {
      const savedFiles = (port: ProjectPort) => vi.mocked(port.saveProject).mock.calls[0][0]

      it('writes screens, widget blocks and HMI Settings, and queues a deleted screen', async () => {
        const { hmiActions } = store.getState()
        hmiActions.create('screen', 'Overview')
        hmiActions.create('screen', 'Old')
        hmiActions.create('widget', 'Badge')
        store.getState().hmiActions.delete('screen', 'Old')

        const projectPort = makeProjectPort()
        await executeSaveProject(store, projectPort, capabilities)

        expect(savedFiles(projectPort).hmiFiles.map((f) => f.relativePath)).toEqual([
          'hmi/Overview.st',
          'hmi/widgets/Badge.st',
          'hmi/settings.json',
        ])
        expect(savedFiles(projectPort).deletions).toContain('hmi/Old.st')
        expect(store.getState().files['Overview'].saved).toBe(true)
      })

      it('forgets a pending monitor layout once the project save writes it', async () => {
        const table = { id: 't1', name: 'Table 1', entries: ['main:motor'], x: 0, y: 0, width: 460, height: 260 }
        store.getState().projectActions.setMonitorLayout({ tables: [table] })
        store.getState().workspaceActions.setIsMonitorLayoutUnsaved(true)

        const result = await executeSaveProject(store, makeProjectPort(), capabilities)

        expect(result.success).toBe(true)
        expect(store.getState().workspace.isMonitorLayoutUnsaved).toBe(false)
        expect(store.getState().workspace.editingState).toBe('saved')
      })

      it('keeps a pending monitor layout when one file is saved without project.json', async () => {
        store.getState().hmiActions.create('screen', 'Overview')
        store.getState().workspaceActions.setIsMonitorLayoutUnsaved(true)

        const result = await executeSaveFile(store, 'Overview', makeProjectPort(), capabilities)

        expect(result.success).toBe(true)
        expect(store.getState().workspace.isMonitorLayoutUnsaved).toBe(true)
        expect(store.getState().workspace.editingState).toBe('unsaved')
      })

      it('writes no HMI files for a project without an HMI', async () => {
        const projectPort = makeProjectPort()
        await executeSaveProject(store, projectPort, capabilities)
        expect(savedFiles(projectPort).hmiFiles).toEqual([])
      })

      it('saves one screen with HMI Settings, and never project.json for it', async () => {
        store.getState().hmiActions.create('screen', 'Overview')
        const projectPort = makeProjectPort()
        const result = await executeSaveFile(store, 'Overview', projectPort, capabilities)
        expect(result.success).toBe(true)
        const paths = vi.mocked(projectPort.saveFile).mock.calls.map(([path]) => path)
        expect(paths.map((p) => p.replace(/^.*\/hmi\//, 'hmi/'))).toEqual(['hmi/Overview.st', 'hmi/settings.json'])
        expect(store.getState().files['Overview'].saved).toBe(true)
      })

      it('reverts a screen to its file on disk', async () => {
        store.getState().hmiActions.create('screen', 'Overview')
        const projectPort = makeProjectPort()
        vi.mocked(projectPort.readFileContent).mockResolvedValue({ success: true, content: 'ON DISK' })
        const result = await reloadFileFromDisk(store, 'Overview', projectPort)
        expect(result.success).toBe(true)
        expect(store.getState().project.data.hmi?.screens[0].source).toBe('ON DISK')
      })
    })

    describe('.dt persistence', () => {
      const savedFiles = (port: ProjectPort) => vi.mocked(port.saveProject).mock.calls[0][0]

      it('writes every data type to its own .dt file and never queues it for deletion', async () => {
        store.getState().datatypeActions.create({ name: 'Motor', derivation: 'structure' })
        store.getState().datatypeActions.create({ name: 'Colors', derivation: 'enumerated' })

        const projectPort = makeProjectPort()
        await executeSaveProject(store, projectPort, capabilities)

        expect(savedFiles(projectPort).deletions).not.toContain('datatypes/Motor.dt')
        expect(savedFiles(projectPort).dataTypeFiles).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ relativePath: 'datatypes/Motor.dt' }),
            expect.objectContaining({ relativePath: 'datatypes/Colors.dt' }),
          ]),
        )
      })

      it('echoes an unparseable .dt file back instead of dropping it', async () => {
        store
          .getState()
          .projectActions.setUnparsedDataTypeFiles([{ relativePath: 'datatypes/Broken.dt', content: 'TYPE not valid' }])

        const projectPort = makeProjectPort()
        await executeSaveProject(store, projectPort, capabilities)

        expect(savedFiles(projectPort).deletions).not.toContain('datatypes/Broken.dt')
        expect(savedFiles(projectPort).dataTypeFiles).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ relativePath: 'datatypes/Broken.dt', content: 'TYPE not valid' }),
          ]),
        )
      })

      it('leaves project.json carrying no data types', async () => {
        store.getState().datatypeActions.create({ name: 'Motor', derivation: 'structure' })

        const projectPort = makeProjectPort()
        await executeSaveProject(store, projectPort, capabilities)

        expect(JSON.parse(savedFiles(projectPort).projectJson).data.dataTypes).toEqual([])
      })

      // The filter is generalised beyond data types; this pins the longest-exposed case, a recreated POU file.
      it('does not delete a POU file this same save is writing', async () => {
        const { pouActions } = store.getState()
        pouActions.create({ type: 'program', name: 'Recreated', language: 'st' })
        store.getState().pouActions.delete('Recreated')
        store.getState().pouActions.create({ type: 'program', name: 'Recreated', language: 'st' })

        const projectPort = makeProjectPort()
        await executeSaveProject(store, projectPort, capabilities)

        const written: string[] = savedFiles(projectPort).pouFiles.map((f: { relativePath: string }) => f.relativePath)
        const deletions: string[] = savedFiles(projectPort).deletions
        expect(written.some((path) => path.endsWith('Recreated.st'))).toBe(true)
        expect(deletions.filter((path) => path.endsWith('Recreated.st'))).toEqual([])
      })

      // macOS/Windows treat these paths as one file; an exact-string filter would unlink the new write under the old name.
      it('does not delete a path that differs from a written one only by case', async () => {
        store.getState().datatypeActions.create({ name: 'Recased', derivation: 'structure' })
        store.getState().datatypeActions.delete('Recased')
        store.getState().datatypeActions.create({ name: 'recased', derivation: 'structure' })

        const projectPort = makeProjectPort()
        await executeSaveProject(store, projectPort, capabilities)

        expect(savedFiles(projectPort).deletions).not.toContain('datatypes/Recased.dt')
        expect(savedFiles(projectPort).dataTypeFiles).toEqual(
          expect.arrayContaining([expect.objectContaining({ relativePath: 'datatypes/recased.dt' })]),
        )
      })

      it('does not delete a .dt file this same save is writing', async () => {
        // Deletions apply after writes on both platforms, so without the payload filter this would unlink the type it just wrote.
        store.getState().datatypeActions.create({ name: 'Motor', derivation: 'structure' })
        store.getState().datatypeActions.delete('Motor')
        store.getState().datatypeActions.create({ name: 'Motor', derivation: 'structure' })

        const projectPort = makeProjectPort()
        await executeSaveProject(store, projectPort, capabilities)

        expect(savedFiles(projectPort).deletions).not.toContain('datatypes/Motor.dt')
        expect(savedFiles(projectPort).dataTypeFiles).toEqual(
          expect.arrayContaining([expect.objectContaining({ relativePath: 'datatypes/Motor.dt' })]),
        )
      })
    })
  })

  describe('executeSaveFile', () => {
    // A single-file save must migrate the whole set, or project.json and the new .dt disagree.
    describe('.dt migration of a pre-DOPE-385 project', () => {
      const savedPaths = (port: ProjectPort) => vi.mocked(port.saveFile).mock.calls.map((c) => c[0])

      beforeEach(() => {
        const state = store.getState()
        state.datatypeActions.create({ name: 'MigEdited', derivation: 'structure' })
        state.datatypeActions.create({ name: 'MigUntouched', derivation: 'enumerated' })
        // The single-file save resolves its target through the file registry the project tree populates.
        state.fileActions.addFile({ name: 'MigEdited', type: 'data-type', filePath: 'MigEdited' })
      })

      it('writes every .dt and rewrites project.json when the project still owes a migration', async () => {
        store.getState().projectActions.setDataTypesNeedMigration(true)

        const projectPort = makeProjectPort()
        const result = await executeSaveFile(store, 'MigEdited', projectPort, capabilities)

        expect(result.success).toBe(true)
        const paths: string[] = savedPaths(projectPort)
        expect(paths.some((p) => p.endsWith('MigEdited.dt'))).toBe(true)
        // The type the user did NOT save still has to reach disk, or reopening the project would drop it.
        expect(paths.some((p) => p.endsWith('MigUntouched.dt'))).toBe(true)
        // project.json goes last so a failed .dt write leaves the inline list intact.
        expect(paths[paths.length - 1].endsWith('project.json')).toBe(true)
        const lastCall = vi.mocked(projectPort.saveFile).mock.calls.at(-1)
        const projectJson: string = typeof lastCall?.[1] === 'string' ? lastCall[1] : '{}'
        expect(JSON.parse(projectJson)).toMatchObject({ data: { dataTypes: [] } })
        expect(store.getState().dataTypesNeedMigration).toBe(false)
      })

      // `recordSavedFiles` must track every migrated file, or the untouched ones stay marked dirty forever.
      it('records every migrated file with version control, not just the edited one', async () => {
        store.getState().projectActions.setDataTypesNeedMigration(true)

        await executeSaveFile(store, 'MigEdited', makeProjectPort(), capabilities)

        const recorded = Object.keys(store.getState().versionControl.rawLoadedContent)
        expect(recorded).toEqual(
          expect.arrayContaining(['datatypes/MigEdited.dt', 'datatypes/MigUntouched.dt', 'project.json']),
        )
      })

      it('writes only the edited .dt once the project has already migrated', async () => {
        store.getState().projectActions.setDataTypesNeedMigration(false)

        const projectPort = makeProjectPort()
        await executeSaveFile(store, 'MigEdited', projectPort, capabilities)

        const paths: string[] = savedPaths(projectPort)
        expect(paths).toHaveLength(1)
        expect(paths[0].endsWith('MigEdited.dt')).toBe(true)
      })

      it('leaves the migration owed when a .dt write fails', async () => {
        store.getState().projectActions.setDataTypesNeedMigration(true)

        const projectPort = makeProjectPort()
        vi.mocked(projectPort.saveFile).mockResolvedValue({ success: false, error: 'disk full' })
        const result = await executeSaveFile(store, 'MigEdited', projectPort, capabilities)

        expect(result.success).toBe(false)
        expect(store.getState().dataTypesNeedMigration).toBe(true)
      })
    })

    // An unreadable .dt still gets a tab and a code view, so Ctrl+S on it is a realistic action.
    it('names the real problem when an unparseable .dt cannot be saved', async () => {
      store
        .getState()
        .projectActions.setUnparsedDataTypeFiles([{ relativePath: 'datatypes/Broken.dt', content: 'TYPE bad' }])
      store.getState().fileActions.addFile({ name: 'Broken', type: 'data-type', filePath: 'Broken' })

      const projectPort = makeProjectPort()
      const result = await executeSaveFile(store, 'Broken', projectPort, capabilities)

      expect(result.success).toBe(false)
      expect(projectPort.saveFile).not.toHaveBeenCalled()
      expect(lastToast()?.description).toContain('could not be parsed')
      expect(lastToast()?.variant).toBe('fail')
    })

    it('refuses to write the stale body of a failing flow', async () => {
      createLadderPou('BrokenFile')
      corruptFlow('BrokenFile')

      const projectPort = makeProjectPort()
      const result = await executeSaveFile(store, 'BrokenFile', projectPort, capabilities)

      expect(result.success).toBe(false)
      expect(projectPort.saveFile).not.toHaveBeenCalled()
      expect(flowUpdated('BrokenFile')).toBe(true)
    })

    describe('a cloud write that did not land', () => {
      beforeEach(() => {
        resetResumeSaveForTests(liveSession())
      })

      afterEach(() => {
        resetResumeSaveForTests()
      })

      it('queues the file for sign-in when the write says the session is gone', async () => {
        createLadderPou('CloudFile')
        const projectPort = makeProjectPort()
        vi.mocked(projectPort.saveFile).mockResolvedValue({ success: false, reason: 'signed-out' })

        const result = await executeSaveFile(store, 'CloudFile', projectPort, capabilities)

        expect(result.success).toBe(false)
        expect(hasSaveWaitingForSignIn()).toBe(true)
        expect(lastToast()?.description).toContain('"CloudFile" saves on its own')
      })

      it('falls back to Save As for the whole project on the desktop when Autonomy Edge cannot be reached', async () => {
        createLadderPou('OfflineFile')
        const projectPort = makeProjectPort()
        vi.mocked(projectPort.saveFile).mockResolvedValue({ success: false, reason: 'unreachable' })

        const result = await executeSaveFile(store, 'OfflineFile', projectPort, {
          ...capabilities,
          hasLocalFilesystem: true,
        })

        expect(result.success).toBe(true)
        expect(projectPort.pickPath).toHaveBeenCalled()
        expect(projectPort.saveProject).toHaveBeenCalled()
        expect(hasSaveWaitingForSignIn()).toBe(false)
      })

      it('still names a plain write failure as one', async () => {
        createLadderPou('BrokenDisk')
        const projectPort = makeProjectPort()
        vi.mocked(projectPort.saveFile).mockResolvedValue({ success: false, error: 'disk full' })

        const result = await executeSaveFile(store, 'BrokenDisk', projectPort, {
          ...capabilities,
          hasLocalFilesystem: true,
        })

        expect(result.success).toBe(false)
        expect(projectPort.pickPath).not.toHaveBeenCalled()
        expect(lastToast()).toMatchObject({ title: 'Error saving file', description: 'disk full' })
      })
    })

    it('writes a valid flow normally', async () => {
      createLadderPou('ValidFile')

      const projectPort = makeProjectPort()
      const result = await executeSaveFile(store, 'ValidFile', projectPort, capabilities)

      expect(result.success).toBe(true)
      expect(projectPort.saveFile).toHaveBeenCalled()
      expect(flowUpdated('ValidFile')).toBe(false)
    })

    it('leaves an unrelated failing POU untouched', async () => {
      createLadderPou('TargetFile')
      createLadderPou('Unrelated')
      corruptFlow('Unrelated')

      const projectPort = makeProjectPort()
      const result = await executeSaveFile(store, 'TargetFile', projectPort, capabilities)

      expect(result.success).toBe(true)
      expect(projectPort.saveFile).toHaveBeenCalled()
      // The flush is scoped to the target, so the unrelated flow is never validated and never warns.
      expect(warn).not.toHaveBeenCalled()
      expect(flowUpdated('Unrelated')).toBe(true)
    })
  })
})

/** Narrows the written project.json instead of asserting its shape. */
function parseProjectJson(contents: string): { data: Record<string, unknown> } {
  const parsed: unknown = JSON.parse(contents)
  if (typeof parsed !== 'object' || parsed === null || !('data' in parsed)) {
    throw new Error('project.json has no data object')
  }
  const data: unknown = parsed.data
  if (typeof data !== 'object' || data === null) throw new Error('project.json has no data object')
  return { data: { ...data } }
}

describe('project.json carries the monitoring layout', () => {
  const table = {
    id: 'table-1',
    name: 'Motors',
    entries: ['main:motor'],
    x: 10,
    y: 20,
    width: 460,
    height: 260,
  }

  it('writes the tables the monitoring screen holds', () => {
    store.getState().projectActions.setMonitorLayout({ tables: [table] })

    const parsed = parseProjectJson(buildAllProjectFileContentsPure(store)['project.json'])

    expect(parsed.data.monitor).toEqual({ tables: [table] })
  })

  it('omits the field while the project has no table, so its shape does not change', () => {
    store.getState().projectActions.setMonitorLayout({ tables: [] })

    const parsed = parseProjectJson(buildAllProjectFileContentsPure(store)['project.json'])

    expect('monitor' in parsed.data).toBe(false)
  })
})

// project.json is built field-by-field; an omitted field silently drops that list (it has no file of its own).
describe('project.json carries global variable lists', () => {
  const createList = (name: string, members: string[]) => {
    const state = store.getState()
    state.projectActions.createGlobalVariableList(name)
    state.projectActions.updateGlobalVariableList(
      name,
      members.map((member) => ({
        name: member,
        class: 'global' as const,
        type: { definition: 'base-type' as const, value: 'BOOL' },
        location: '',
        initialValue: '',
        documentation: '',
      })),
    )
  }

  it('serializes a list and its members into project.json', () => {
    createList('SaveProbe', ['ProbeMember'])

    const payload = buildAllProjectFileContentsPure(store)['project.json']

    expect(payload).toContain('SaveProbe')
    expect(payload).toContain('ProbeMember')
    expect(JSON.parse(payload).data.globalVariableLists).toHaveLength(1)
  })

  it('writes an empty array rather than omitting the field', () => {
    // A reader can't tell "no lists" from "an older build that didn't know about them" if the key is simply absent.
    const parsed = JSON.parse(buildAllProjectFileContentsPure(store)['project.json']) as {
      data: { globalVariableLists?: unknown }
    }

    expect(Array.isArray(parsed.data.globalVariableLists)).toBe(true)
  })

  it('folds a pending code-view buffer in before serializing', () => {
    // Ctrl+S with the caret still in Monaco fires no blur, so the list would otherwise serialize stale.
    store.getState().globalVariableListActions.create('DraftProbe')
    store.getState().editorActions.updateModelStructureForName('DraftProbe', {
      display: 'code',
      code: 'VAR_GLOBAL\n  TypedMember : INT;\nEND_VAR\n',
    })

    const payload = buildAllProjectFileContentsPure(store)['project.json']

    expect(payload).toContain('TypedMember')
  })
})

// An unparseable declaration is saved as text, never refused, matching a POU's unparseable variables block.
describe('an unparseable list declaration is saved as text', () => {
  const brokenDeclaration = 'VAR_GLOBAL\n  A : BOOL\nEND_VAR\n'

  const openWithBrokenText = (name: string) => {
    store.getState().globalVariableListActions.create(name)
    store.getState().editorActions.updateModelStructureForName(name, { display: 'code', code: brokenDeclaration })
  }

  it('still reports the save as successful', async () => {
    openWithBrokenText('BrokenSave')

    const result = await executeSaveProject(store, makeProjectPort(), capabilities)

    expect(result.success).toBe(true)
  })

  it('writes the raw declaration into project.json', async () => {
    openWithBrokenText('BrokenPersist')
    await executeSaveProject(store, makeProjectPort(), capabilities)

    const payload = buildAllProjectFileContentsPure(store)['project.json']
    const saved = (
      JSON.parse(payload) as { data: { globalVariableLists: { name: string; text?: string }[] } }
    ).data.globalVariableLists.find((l) => l.name === 'BrokenPersist')

    expect(saved?.text).toBe(brokenDeclaration)
  })

  it('drops the preserved text once the declaration parses again', async () => {
    openWithBrokenText('BrokenThenFixed')
    await executeSaveProject(store, makeProjectPort(), capabilities)

    store.getState().editorActions.updateModelStructureForName('BrokenThenFixed', {
      display: 'code',
      code: 'VAR_GLOBAL\n  A : BOOL;\nEND_VAR\n',
    })
    await executeSaveProject(store, makeProjectPort(), capabilities)

    const list = store.getState().project.data.globalVariableLists?.find((l) => l.name === 'BrokenThenFixed')
    expect(list?.text).toBeUndefined()
    expect(list?.variables.map((v) => v.name)).toEqual(['A'])
  })
})

// A retrieved project sits in a scratch directory the app prunes; both save entry points must refuse and say so.
describe('a project with no location the user chose', () => {
  beforeEach(() => {
    store.getState().workspaceActions.setIsEphemeralProject(true)
  })

  it('refuses Save Project and points at Save As', async () => {
    const port = makeProjectPort()

    const result = await executeSaveProject(store, port, capabilities)

    expect(result).toEqual({ success: false })
    expect(port.saveProject).not.toHaveBeenCalled()
    expect(lastToast()?.title).toBe('This project has no location yet')
  })

  it('refuses Save File too — one file lands in the same temporary place', async () => {
    createLadderPou('ScratchPou')
    const port = makeProjectPort()

    const result = await executeSaveFile(store, 'ScratchPou', port, capabilities)

    expect(result).toEqual({ success: false })
    expect(port.saveFile).not.toHaveBeenCalled()
    expect(lastToast()?.title).toBe('This project has no location yet')
  })

  it('still lets the build flush the tree it has to compile from', async () => {
    const port = makeProjectPort()

    const result = await executeSaveProject(store, port, capabilities, 'pre-build')

    expect(result.success).toBe(true)
    expect(port.saveProject).toHaveBeenCalled()
  })
})

/**
 * A project saved before blocks wrote their library into `project.libraries`
 * still has the FB instances in its variables tables. On the side that has the
 * library installed, the save reads usage from those and writes the entry, so
 * the other side finally has something to warn about.
 */
describe('project.json libraries', () => {
  const POU = 'LibUsageProbe'

  beforeEach(() => {
    const state = store.getState()
    state.libraryActions.setSystemLibraries([
      { name: 'demo-utils', author: 'qa', version: '2.1.0', stPath: '', cPath: '', pous: [{ name: 'ANALOGSCALE' }] },
    ] as unknown as Parameters<typeof state.libraryActions.setSystemLibraries>[0])
    state.libraryActions.setBundledLibraryNames([])
    state.libraryActions.setProjectLibraries([])
    state.pouActions.create({ type: 'program', name: POU, language: 'st' })
    state.projectActions.createVariable({
      data: {
        id: 'v-scale',
        name: 'Scale0',
        type: { definition: 'derived', value: 'ANALOGSCALE' },
        class: 'local',
        location: '',
        documentation: '',
        debug: false,
      },
      scope: 'local',
      associatedPou: POU,
    })
  })

  it('writes the library an FB instance comes from, even when nothing declared it', () => {
    const parsed = JSON.parse(buildAllProjectFileContentsPure(store)['project.json']) as {
      data: { libraries: { name: string; version: string }[] }
    }

    expect(parsed.data.libraries).toEqual([{ name: 'demo-utils', version: '2.1.0' }])
  })

  it('keeps a declared entry as declared, without duplicating it', () => {
    store.getState().libraryActions.setProjectLibraries([{ name: 'demo-utils', version: '1.0.0' }])

    const parsed = JSON.parse(buildAllProjectFileContentsPure(store)['project.json']) as {
      data: { libraries: { name: string; version: string }[] }
    }

    // The declared version wins: the save fills gaps, it does not rewrite choices.
    expect(parsed.data.libraries).toEqual([{ name: 'demo-utils', version: '1.0.0' }])
  })

  describe('after a missing library is removed from the project', () => {
    type LibraryRef = { name: string; version: string }

    const isLibraryRef = (value: unknown): value is LibraryRef =>
      typeof value === 'object' &&
      value !== null &&
      'name' in value &&
      typeof value.name === 'string' &&
      'version' in value &&
      typeof value.version === 'string'

    const savedRefs = (): LibraryRef[] => {
      const parsed: unknown = JSON.parse(buildAllProjectFileContentsPure(store)['project.json'])
      if (typeof parsed !== 'object' || parsed === null || !('data' in parsed)) {
        throw new Error('project.json has no data object')
      }
      const { data } = parsed
      if (typeof data !== 'object' || data === null || !('libraries' in data)) {
        throw new Error('project.json data has no libraries field')
      }
      const libraries: unknown = data.libraries
      if (!Array.isArray(libraries)) {
        throw new Error('project.json data.libraries is not an array')
      }
      const entries: unknown[] = libraries
      if (!entries.every(isLibraryRef)) {
        throw new Error('project.json data.libraries has an entry without a string name and version')
      }
      return entries
    }

    beforeEach(() => {
      const actions = store.getState().libraryActions
      actions.setProjectLibraries([
        { name: 'demo-utils', version: '2.1.0' },
        { name: 'ghost-lib', version: '1.0.0' },
      ])
      actions.disableLibrary('ghost-lib')
    })

    it('leaves the removed library out of project.json', () => {
      expect(savedRefs()).toEqual([{ name: 'demo-utils', version: '2.1.0' }])
    })

    it('reports nothing missing when the saved list is loaded again', () => {
      store.getState().libraryActions.setProjectLibraries(savedRefs())

      expect(store.getState().missingLibraries).toEqual([])
    })
  })
})

/**
 * Reloading a POU whose file changed outside the editor (DOPE-650).
 *
 * The file is the source of truth for the declarations, so a reload has to take
 * the file's own text. It used to restore only the variables and the body, and
 * the reclassify pass that follows then read the text the store was ALREADY
 * holding — so a comment or a re-indent made on disk was reverted on the next
 * save, silently.
 */
describe('reloadPouFromDisk', () => {
  const portReturning = (content: string): ProjectPort =>
    ({
      readFileContent: vi.fn().mockResolvedValue({ success: true, content }),
    }) as unknown as ProjectPort

  const seedTextualPou = (name: string, text: string) => {
    const state = store.getState()
    expect(state.pouActions.create({ type: 'program', name, language: 'st' }).ok).toBe(true)
    state.projectActions.setPouVariablesText(name, text)
    state.projectActions.setPouVariables({
      pouName: name,
      variables: [
        {
          name: 'a',
          class: 'local',
          type: { definition: 'base-type', value: 'INT' },
          location: '',
          documentation: '',
          debug: false,
        },
      ],
    })
  }

  const textOf = (name: string) => store.getState().project.data.pous.find((pou) => pou.name === name)?.variablesText

  const openEditor = (name: string) =>
    store.getState().editorActions.addModel({
      type: 'plc-textual',
      meta: { name, path: `/pous/${name}`, language: 'st', pouType: 'program' },
      variable: { display: 'table', description: '', classFilter: 'All', selectedRow: '-1' },
    })

  it('takes the declaration text from the file, comments and all', async () => {
    seedTextualPou('Reloaded', 'VAR\n  a : INT;\nEND_VAR')
    const onDisk =
      'PROGRAM Reloaded\nVAR\n  (* renamed on disk *)\n  a : INT;\n  b : BOOL;\nEND_VAR\n\na := 1;\n\nEND_PROGRAM'

    await reloadPouFromDisk(store, 'Reloaded', portReturning(onDisk))

    expect(textOf('Reloaded')).toBe('VAR\n  (* renamed on disk *)\n  a : INT;\n  b : BOOL;\nEND_VAR')
    expect(
      store
        .getState()
        .project.data.pous.find((pou) => pou.name === 'Reloaded')
        ?.interface?.variables.map((variable) => variable.name),
    ).toEqual(['a', 'b'])
  })

  /**
   * The code view holds the pre-reload text and it parses, so the regenerate that
   * `applyPouSnapshot` triggers preferred it and patched it straight back over the
   * text just read from disk — reverting the external edit the reload exists to pick
   * up. The buffer is the user's newest word only while it is still theirs.
   */
  it('replaces an open code-view buffer with the text from disk', async () => {
    seedTextualPou('ReloadOpen', 'VAR\n  a : INT;\nEND_VAR')
    openEditor('ReloadOpen')
    store.getState().editorActions.updateModelVariablesForName('ReloadOpen', {
      display: 'code',
      code: 'VAR\n  a : INT;\nEND_VAR',
    })
    const onDisk = 'PROGRAM ReloadOpen\nVAR\n  (* from disk *)\n  a : DINT;\nEND_VAR\n\na := 1;\n\nEND_PROGRAM'

    await reloadPouFromDisk(store, 'ReloadOpen', portReturning(onDisk))

    const model = store.getState().editorActions.getEditorFromEditors('ReloadOpen')
    const variable = model && 'variable' in model ? model.variable : undefined
    expect(variable && 'code' in variable ? variable.code : undefined).toBe(
      'VAR\n  (* from disk *)\n  a : DINT;\nEND_VAR',
    )
    expect(textOf('ReloadOpen')).toBe('VAR\n  (* from disk *)\n  a : DINT;\nEND_VAR')
  })

  it('leaves a table-view model alone', async () => {
    seedTextualPou('ReloadTable', 'VAR\n  a : INT;\nEND_VAR')
    openEditor('ReloadTable')
    const onDisk = 'PROGRAM ReloadTable\nVAR\n  a : DINT;\nEND_VAR\n\na := 1;\n\nEND_PROGRAM'

    await reloadPouFromDisk(store, 'ReloadTable', portReturning(onDisk))

    const model = store.getState().editorActions.getEditorFromEditors('ReloadTable')
    const variable = model && 'variable' in model ? model.variable : undefined
    expect(variable?.display).toBe('table')
    expect(textOf('ReloadTable')).toBe('VAR\n  a : DINT;\nEND_VAR')
  })

  it('keeps an invalid set from disk as text and marks it for the code view', async () => {
    seedTextualPou('ReloadInvalid', 'VAR\n  a : INT;\nEND_VAR')
    const onDisk = 'PROGRAM ReloadInvalid\nVAR\n  a : INT;\n  a : DINT;\nEND_VAR\n\na := 1;\n\nEND_PROGRAM'

    await reloadPouFromDisk(store, 'ReloadInvalid', portReturning(onDisk))

    const pou = store.getState().project.data.pous.find((candidate) => candidate.name === 'ReloadInvalid')
    expect(pou?.variablesTextUnparsed).toBe(true)
    expect(pou?.variablesText).toBe('VAR\n  a : INT;\n  a : DINT;\nEND_VAR')
  })
})

describe('the configurator and I/O Mapping screens save and revert as one', () => {
  const BOARD = 'UC20-M3000'
  const CONFIGURATOR = 'Backplane Configuration'
  const MAPPING = 'I/O Mapping'
  const board: BoardInfo = {
    compiler: 'openplc-compiler',
    core: 'openplc',
    preview: 'generic.png',
    specs: {},
    vpp: {
      packageId: 'com.weidmuller.ucontrol',
      vendor: 'Weidmuller',
      deviceId: 'uc20-m3000',
      packagePath: '/packages/com.weidmuller.ucontrol',
      screens: { [CONFIGURATOR]: CONFIGURATOR_SCREEN, [MAPPING]: MAPPING_SCREEN },
      moduleSystem: null,
    },
  }

  const vendorScreenData = () => store.getState().deviceDefinitions.configuration.vendorScreenData ?? {}
  const fileOf = (name: string) => store.getState().fileActions.getFile({ name }).file

  function writeStation(archive: string, alias: string) {
    store.getState().deviceActions.setConfiguratorSnapshot('configurator', {
      configurator: { archive, controller: BOARD, bundleVersion: '3.5.22' },
      deviceSetup: { modules: [{ guid: 'g1', instanceName: 'M_1', typeId: 't1', slot: 1 }] },
      moduleConfiguration: { slots: [`${archive}-module`] },
      ioMapping: { entries: [] },
    })
    store.getState().deviceActions.setVendorScreenData('io-mapping', { entries: [], alias })
  }

  beforeEach(() => {
    store.getState().deviceActions.setAvailableOptions({ availableBoards: new Map([[BOARD, board]]) })
    store.getState().deviceActions.setDeviceBoard(BOARD)
    for (const name of [CONFIGURATOR, MAPPING]) {
      store.getState().fileActions.addFile({ name, type: 'vendor-screen', filePath: '', cleanState: '{}' })
      store.getState().fileActions.updateFile({ name, saved: false })
    }
    writeStation('first', 'first_alias')
  })

  it('writes the archive, the device setup, the module slots and the mapping from either tab, and marks both saved', async () => {
    const projectPort = makeProjectPort()
    const result = await executeSaveFile(store, MAPPING, projectPort, capabilities)

    expect(result.success).toBe(true)
    const written: unknown = JSON.parse(String(vi.mocked(projectPort.saveFile).mock.calls[0]?.[1]))
    expect(written).toMatchObject({
      vendorScreenData: {
        configurator: { archive: 'first' },
        'device-setup': { modules: [{ guid: 'g1' }] },
        'module-configuration': { slots: ['first-module'] },
        'io-mapping': { alias: 'first_alias' },
      },
    })
    expect(fileOf(CONFIGURATOR)).toMatchObject({ saved: true, cleanState: fileOf(MAPPING)?.cleanState })
    expect(fileOf(MAPPING)?.saved).toBe(true)
  })

  it('reverts to what a whole-project save wrote, not to the state the tabs opened with', async () => {
    await executeSaveProject(store, makeProjectPort(), capabilities)
    writeStation('second', 'second_alias')

    await reloadFileFromDisk(store, MAPPING, makeProjectPort())

    expect(vendorScreenData()).toMatchObject({
      configurator: { archive: 'first' },
      'module-configuration': { slots: ['first-module'] },
      'io-mapping': { alias: 'first_alias' },
    })
  })

  it("restores the configurator's archive when the I/O Mapping tab is closed without saving", async () => {
    await executeSaveFile(store, CONFIGURATOR, makeProjectPort(), capabilities)
    writeStation('second', 'second_alias')

    const result = await reloadFileFromDisk(store, MAPPING, makeProjectPort())

    expect(result.success).toBe(true)
    expect(vendorScreenData()).toMatchObject({
      configurator: { archive: 'first' },
      'module-configuration': { slots: ['first-module'] },
      'io-mapping': { alias: 'first_alias' },
    })
  })
})
