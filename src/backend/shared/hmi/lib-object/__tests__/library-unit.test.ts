/** @jest-environment node */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { WasmCompileRequest, WasmCompileResult } from '../../../../../middleware/shared/ports/wasm-toolchain-types'
import { compileUserLibrary } from '../../../library/__tests__/fixtures/user-library'
import { composeHmiArtefact } from '../../artefact/compose-hmi-artefact'
import { buildHmiPreview, type HmiPreviewResources } from '../../preview/build-hmi-preview'
import { sampleProject } from '../../unit/__tests__/fixtures/sample-project'
import { installedWidgetArchives } from '../../unit/__tests__/fixtures/widget-libraries'
import {
  HMI_LIBRARY_CXX_FLAGS,
  hmiLibraryUnits,
  libraryOfFile,
  sharedWidgetLibraries,
  shareLibraryUnits,
} from '../library-unit'

/* The bundled HMI sources: resources/sources/hmi in the editor, src/assets/firmware/hmi on the web. */
const HMI_DIR =
  ['resources/sources/hmi', 'src/assets/firmware/hmi']
    .map((dir) => join(process.cwd(), dir))
    .find((dir) => existsSync(dir)) ?? 'missing-hmi-sources'
const LIBS = join(process.cwd(), 'node_modules', 'strucpp', 'libs')
const plcLibrary = (name: string): unknown => JSON.parse(readFileSync(join(LIBS, `${name}.stlib`), 'utf-8'))

function readAll(dir: string, prefix = ''): Record<string, Uint8Array> {
  const out: Record<string, Uint8Array> = {}
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) Object.assign(out, readAll(path, `${prefix}${entry.name}/`))
    else out[`${prefix}${entry.name}`] = new Uint8Array(readFileSync(path))
  }
  return out
}

const resources: HmiPreviewResources = {
  runtimeHeaders: { 'iec_types.hpp': '// types' },
  hmiSources: { 'core/hmi_core.c': '// core', 'preview/hmi_preview_host.cpp': '// host' },
  readFont: (file) => Promise.resolve(new Uint8Array(readFileSync(join(HMI_DIR, 'fonts', file)))),
  projectLibraries: installedWidgetArchives(),
}

const widgetLibraries = () => sharedWidgetLibraries(installedWidgetArchives()).shared

const EXTRA = `FUNCTION_BLOCK Extra EXTENDS HmiLamp
END_FUNCTION_BLOCK
`
const LEAVES = [
  ['INSTANCE0.LEVEL', 0, 3],
  ['INSTANCE0.RUNNING', 0, 4],
  ['INSTANCE0.SPEED', 0, 5],
  ['INSTANCE0.TAG', 1, 0],
  ['ALARMON', 2, 0],
].map(([path, arrayIdx, elemIdx]) => ({ path, arrayIdx, elemIdx, type: 'BOOL', size: 1 }))
const WASM = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
const done: WasmCompileResult = {
  ok: true,
  wasm: WASM,
  stats: { units: 1, cached: 0 },
  diagnostics: [],
}

/** A user widget library whose widget runs a TON, compiled against the bundled widget libraries and iec-standard-fb. */
const blinkLibrary = (): unknown =>
  compileUserLibrary(
    'user-blink',
    `FUNCTION_BLOCK BlinkLamp EXTENDS HmiLamp
  VAR Pulse : TON; END_VAR
  Pulse(IN := NOT Pulse.Q, PT := T#500ms);
  Value := Pulse.Q;
END_FUNCTION_BLOCK
`,
    [...installedWidgetArchives(), plcLibrary('iec-standard-fb')],
  )

const BLINKING = `FUNCTION_BLOCK Blinking EXTENDS HmiScreen
  VAR
    Body : HmiVerticalStack;
    Lamp : BlinkLamp := (Parent := 'Body');
  END_VAR
END_FUNCTION_BLOCK
`

/** The sample project with a screen showing the user library's widget. */
const blinkProject = () => ({
  ...sampleProject(),
  screens: [...sampleProject().screens, { name: 'Blinking', source: BLINKING }],
})

async function previewRequest(project = sampleProject(), extra: unknown[] = []): Promise<WasmCompileRequest> {
  const requests: WasmCompileRequest[] = []
  const withExtra = { ...resources, projectLibraries: [...resources.projectLibraries, ...extra] }
  const build = await buildHmiPreview(project, withExtra, (request) => {
    requests.push(request)
    return Promise.resolve(done)
  })
  if (!build.ok) throw new Error(JSON.stringify(build.errors))
  return requests[0]
}

/** The library units of a request: their files and how each compiles. */
function libraryPart(request: WasmCompileRequest) {
  const units = request.units.filter((u) => u.source.startsWith('hmilib/'))
  const files = Object.fromEntries(Object.entries(request.files).filter(([path]) => path.startsWith('hmilib/')))
  return { units, files }
}

describe('widget library units', () => {
  it('generates the library from its archive alone, whole, with its own declarations only', async () => {
    const built = await hmiLibraryUnits(widgetLibraries())
    if (!built.ok) throw new Error(built.error)
    const [{ units, factory, files }] = built.units
    expect(units.length).toBeGreaterThan(1)
    const [unit] = units
    units.forEach((part) =>
      expect(part).toEqual({
        source: expect.stringMatching(/^hmilib\/standard_widgets\/standard_widgets__part\d+\.cpp$/),
        language: 'c++',
        flags: [...HMI_LIBRARY_CXX_FLAGS],
        ownFlags: true,
        library: {
          name: 'standard-widgets',
          kind: 'hmi',
          key: unit.library?.key,
          part: Number(/__part(\d+)\.cpp$/.exec(part.source)?.[1]),
        },
      }),
    )
    expect(unit.library?.key).toMatch(/^[0-9a-f]{64}$/)
    expect(files).not.toHaveProperty(['hmilib/standard_widgets/standard_widgets.cpp'])
    expect(factory?.unit).toMatchObject({
      source: 'hmilib/standard_widgets/standard_widgets_factory.cpp',
      library: { name: 'standard-widgets', kind: 'hmi-factory' },
    })
    expect(factory?.unit.library?.key).not.toBe(unit.library?.key)
    const header = files['hmilib/standard_widgets/standard_widgets_libraries.hpp']
    expect(header).toContain('// Library: standard-widgets')
    expect(header).not.toMatch(/STRING_LENGTH|LIST_LENGTH|Library: project-widgets/)
    for (const part of units)
      expect(libraryOfFile('lib_standard_widgets.cpp', files[part.source])).toBe('standard-widgets')
    const factorySource = files[factory?.unit.source ?? '']
    expect(factorySource).toContain('#include "standard_widgets_libraries.hpp"')
    expect(factorySource).toContain('void *hmi_factory_create__standard_widgets(int type)')
    expect(factory?.table.library).toBe('standard-widgets')
    expect(Object.keys(factory?.table.types ?? {})).toEqual(expect.arrayContaining(['HMILABEL', 'HMIBUTTON']))
    const again = await hmiLibraryUnits(widgetLibraries())
    expect(again.ok && again.units[0].files).toEqual(files)
  })

  it("routes the library's widgets to its own table and the project's widget blocks to the unit's", async () => {
    const request = await previewRequest({
      ...sampleProject(),
      widgets: [...sampleProject().widgets, { name: 'Extra', source: EXTRA }],
    })
    const dispatch = request.files['unit/hmi_preview_factory.cpp']
    expect(typeof dispatch === 'string' && dispatch).toContain('return hmi_factory_create__standard_widgets(type - 0);')
    expect(typeof dispatch === 'string' && dispatch).toContain('hmi::EXTRA')
    expect(typeof dispatch === 'string' && dispatch).not.toContain('hmi::HMILABEL()')
    expect(request.units.map((u) => u.source)).toContain('hmilib/standard_widgets/standard_widgets_factory.cpp')
  })

  it("compiles the live elements' code against the screen-base library alone, the same in every project", async () => {
    const plain = await previewRequest()
    const other = await previewRequest(
      { ...sampleProject(), widgets: [...sampleProject().widgets, { name: 'Extra', source: EXTRA }] },
      ['iec-standard-fb'].map(plcLibrary),
    )
    const live = (r: WasmCompileRequest) => r.units.find((u) => u.source === 'hmi/preview/hmi_preview_live.cpp')
    expect(live(plain)).toEqual({
      source: 'hmi/preview/hmi_preview_live.cpp',
      language: 'c++',
      flags: [...HMI_LIBRARY_CXX_FLAGS, '-Ihmi/unit', '-Ihmilib/standard_widgets'],
      ownFlags: true,
    })
    expect(live(other)).toEqual(live(plain))
    expect(plain.files['hmilib/standard_widgets/hmi_preview_widgets.hpp']).toBe(
      '#include "standard_widgets_libraries.hpp"\n',
    )
    expect(plain.files).not.toHaveProperty(['unit/hmi_preview_widgets.hpp'])
    expect(plain.files['groups/factory.cpp']).toBe('#include "hmi_preview_factory.cpp"\n')
  })

  it('gives the same library unit to projects with different PLC libraries and widget blocks', async () => {
    const plain = await previewRequest()
    const project = sampleProject()
    const withLibraries = await previewRequest(
      { ...project, widgets: [...project.widgets, { name: 'Extra', source: EXTRA }] },
      ['iec-standard-fb', 'oscat-basic'].map(plcLibrary),
    )
    expect(libraryPart(plain).units.filter((u) => u.library?.kind === 'hmi').length).toBeGreaterThan(1)
    expect(libraryPart(plain).units.filter((u) => u.library?.kind === 'hmi-factory')).toHaveLength(1)
    expect(libraryPart(withLibraries)).toEqual(libraryPart(plain))
    expect(Object.values(plain.files).some((f) => typeof f === 'string' && f.includes('STRING_LENGTH'))).toBe(false)
    expect(Object.values(withLibraries.files).some((f) => typeof f === 'string' && f.includes('STRING_LENGTH'))).toBe(
      true,
    )
  })

  it('gives a PLC library a user widget references its own HMI unit, with no factory table', async () => {
    const request = await previewRequest(blinkProject(), [plcLibrary('iec-standard-fb'), blinkLibrary()])
    const standard = request.units.filter((u) => u.library?.name === 'iec-standard-fb')
    expect(standard).toEqual([
      {
        source: 'hmilib/iec_standard_fb/iec_standard_fb.cpp',
        language: 'c++',
        flags: [...HMI_LIBRARY_CXX_FLAGS],
        ownFlags: true,
        library: { name: 'iec-standard-fb', kind: 'hmi', key: expect.stringMatching(/^[0-9a-f]{64}$/) },
      },
    ])
    expect(Object.keys(request.files)).not.toContain('unit/lib_iec_standard_fb.cpp')
  })

  it('keeps the bundled widget library units and keys when a user widget library references a PLC library', async () => {
    const plain = libraryPart(await previewRequest())
    const withUser = libraryPart(await previewRequest(blinkProject(), [plcLibrary('iec-standard-fb'), blinkLibrary()]))
    const names = new Set(plain.units.map((u) => u.library?.name))
    const folders = plain.units.map((u) => u.source.slice(0, u.source.lastIndexOf('/') + 1))
    expect(names.has('standard-widgets')).toBe(true)
    expect({
      units: withUser.units.filter((u) => names.has(u.library?.name)),
      files: Object.fromEntries(
        Object.entries(withUser.files).filter(([path]) => folders.some((folder) => path.startsWith(folder))),
      ),
    }).toEqual(plain)
  })

  it('takes the library code out of the generated unit, keeping the widget blocks of the project', async () => {
    const request = await previewRequest()
    expect(Object.keys(request.files)).not.toContain('unit/lib_standard_widgets.cpp')
    expect(Object.keys(request.files)).toContain('unit/lib_project_widgets.cpp')
    expect(request.files).not.toHaveProperty(['groups/library.cpp'])
  })

  it('compiles the library unit alike in the preview and the Runtime v4 build', async () => {
    const requests: WasmCompileRequest[] = []
    const result = await composeHmiArtefact({
      sources: sampleProject(),
      libraries: installedWidgetArchives(),
      capabilities: {},
      debugMapJson: JSON.stringify({ version: 2, md5: 'x', leaves: LEAVES }),
      md5: 'fe3845fc1babc413455ceb7a5ee596bf',
      instances: [{ name: 'instance0', program: 'Main' }],
      hmiSources: readAll(HMI_DIR),
      runtimeHeaders: { 'strucpp_runtime/include/iec_types.hpp': '#pragma once\n' },
      compile: (request) => {
        requests.push(request)
        return Promise.resolve(done)
      },
    })
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
    const code = (part: ReturnType<typeof libraryPart>) => ({
      units: part.units.filter((u) => !u.source.endsWith('_factory.cpp')),
      files: Object.fromEntries(Object.entries(part.files).filter(([path]) => !path.endsWith('_factory.cpp'))),
    })
    expect(code(libraryPart(requests[0]))).toEqual(code(libraryPart(await previewRequest())))
    expect(requests[0].units.map((u) => u.source)).not.toContain('unit/lib_standard_widgets.cpp')
  })

  it('refuses nothing it does not share: files of other libraries stay in the unit', async () => {
    const files = {
      'lib_other.cpp': '// Generated by STruC++\n// Library: other\n',
      'pou_MAIN.cpp': '// Library: standard-widgets\n',
    }
    const shared = await shareLibraryUnits(files, widgetLibraries())
    expect(shared.ok && shared.unitFiles).toEqual(files)
  })
})
