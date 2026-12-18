import { buildAllProjectFileContentsPure } from '../../../../frontend/services/save-actions'
import type { OpenPLCStore } from '../../../../frontend/store'
import { createTestStore } from '../../../../frontend/store/testing'
import { PLANT_CA_2025, PLANT_CA_2026 } from '../../../../frontend/utils/__tests__/fixtures/project-certificates'
import type { PLCProjectCertificate } from '../../types/PLC/open-plc'
import { parseRawProjectFiles, ProjectRefusedError } from '../../utils/parse-project-files'
import {
  buildProjectSnapshot,
  parseProjectSnapshot,
  SNAPSHOT_FORMAT_VERSION,
  toWriteProjectFiles,
} from '../project-snapshot-archive'

/** The toast description of a refused open whose entry `position` breaks the naming rule. */
const NAME_REFUSAL = (position: number): string =>
  `Certificate entry ${position}, field "name": the name breaks the naming rule (1 to 64 letters, digits, underscores, hyphens and dots). Nothing was loaded.`

/**
 * The files the editor's save writes for a project holding `certificates`, by project-relative path. A list put in the
 * store directly skips the add check, so a crafted entry stands for a project file someone edited.
 */
function savedFiles(certificates: PLCProjectCertificate[]): Map<string, string> {
  const store: OpenPLCStore = createTestStore()
  store.setState((s) => ({ ...s, project: { ...s.project, data: { ...s.project.data, certificates } } }))
  return new Map(Object.entries(buildAllProjectFileContentsPure(store)))
}

/** Opens project files the way both apps do: mapped onto the project categories, then parsed. */
function openFiles(files: Map<string, string>) {
  const written = toWriteProjectFiles(
    {
      metadata: {
        formatVersion: SNAPSHOT_FORMAT_VERSION,
        projectName: 'plant-line-1',
        editorVersion: '',
        uploadedBy: '',
        timestamp: '',
        libraries: [],
      },
      files,
      libraries: [],
    },
    '/projects/plant-line-1',
  )
  return parseRawProjectFiles({
    ...written,
    deviceConfig: written.deviceConfig ?? '',
    pinMapping: written.pinMapping ?? '',
    libraryManifest: written.libraryManifest ?? '',
  })
}

/** Stores `files` in a device archive and reads it back, as a retrieve does before opening. */
async function throughArchive(files: Map<string, string>): Promise<Map<string, string>> {
  const { archive } = await buildProjectSnapshot({
    files,
    projectName: 'plant-line-1',
    editorVersion: '4.2.0',
    uploadedBy: 'engineer',
    timestamp: '2026-12-09T12:00:00.000Z',
  })
  return (await parseProjectSnapshot(archive)).files
}

/** The error `open` throws, or `null` when it returns. */
function thrownBy(open: () => unknown): unknown {
  try {
    open()
  } catch (error) {
    return error
  }
  return null
}

describe('the project certificate list', () => {
  it('comes back from the device archive as saved, each name exactly as typed', async () => {
    const certificates = [
      { name: 'Plant-CA', pem: PLANT_CA_2026 },
      { name: 'plc01.ca_2025', pem: PLANT_CA_2025 },
    ]

    const opened = openFiles(await throughArchive(savedFiles(certificates)))

    expect(opened.projectData.certificates).toEqual(certificates)
  })
})

describe('AS-ED-02: a crafted certificate entry is refused where it enters the project', () => {
  it('refuses to open a project file whose entry 2 is named ca1";}static int x=0;/*AS-ED-02*/, naming it and "name"', () => {
    const files = savedFiles([
      { name: 'plant-ca', pem: PLANT_CA_2026 },
      { name: 'ca1";}static int x=0;/*AS-ED-02*/', pem: PLANT_CA_2026 },
    ])

    const refusal = thrownBy(() => openFiles(files))

    expect(refusal).toBeInstanceOf(ProjectRefusedError)
    expect(refusal instanceof Error ? refusal.message : refusal).toBe(NAME_REFUSAL(2))
  })

  it('imports an archive whose entry name holds a line break, then refuses it on open, naming the entry and "name"', async () => {
    const retrieved = await throughArchive(savedFiles([{ name: 'ca1\n/*AS-ED-02*/', pem: PLANT_CA_2026 }]))
    const refusal = thrownBy(() => openFiles(retrieved))

    expect(refusal).toBeInstanceOf(ProjectRefusedError)
    expect(refusal instanceof Error ? refusal.message : refusal).toBe(NAME_REFUSAL(1))
  })
})
