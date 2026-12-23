/** Saves projects with SFC POUs through the real store and opens what was written in a new one. */

import { apiFilesToRaw, envelopeFromWriteProjectFiles } from '../../../backend/shared/project/api-envelope'
import { parseRawProjectFiles } from '../../../backend/shared/utils/parse-project-files'
import type { PlatformCapabilities } from '../../../middleware/shared/ports/platform-capabilities'
import type { ProjectPort, WriteProjectFiles } from '../../../middleware/shared/ports/project-port'
import type { SfcBlock } from '../../../middleware/shared/utils/sfc-layout/blocks'
import { parseSfcChart, printSfcChart } from '../../../middleware/shared/utils/sfc-layout/text'
import type { OpenPLCStore } from '../../store'
import { linkedPous, renameInBlock } from '../../store/slices/shared/linked-pous'
import { createTestStore } from '../../store/testing'
import { resolveExternalBodyReload } from '../external-pou-reload'
import { executeSaveFile, executeSaveProject, reloadSfcPouFromExternalChange } from '../save-actions'

const capabilities = { isNativeApplication: true, hasEdgeAccount: true } as PlatformCapabilities

const MIXER_CHART = [
  'INITIAL_STEP Idle',
  'TRANSITION := StartButton;',
  'STEP Filling',
  '  N InletValve',
  '  P { FillCount := FillCount + 1; }',
  'TRANSITION := LevelHigh;',
  'PARALLEL',
  '  BRANCH',
  '    STEP Mixing',
  '      D T#5s StartAgitator()',
  '  BRANCH',
  '    STEP Heating',
  '      N Heater',
  'END_PARALLEL',
  'ALTERNATIVE',
  '  BRANCH',
  '    TRANSITION TempReached()',
  '  BRANCH',
  '    TRANSITION Jammed()',
  '    STEP Alarm',
  '      S `Alarm Horn`',
  '    TRANSITION := AlarmReset;',
  '    JUMP Idle',
  'END_ALTERNATIVE',
  'STEP Draining',
  '  N OutletValve',
  'TRANSITION := TankEmpty;',
  'JUMP Idle',
].join('\n')

const LIFT_CHART = ['INITIAL_STEP Down', 'TRANSITION := Call;', 'STEP Up', '  EXIT Brake', 'TRANSITION := TRUE;'].join(
  '\n',
)

type Saved = { files: Map<string, string>; deletions: string[]; write: WriteProjectFiles }

async function save(store: OpenPLCStore): Promise<Saved> {
  let write: WriteProjectFiles | undefined
  const port = {
    saveProject: (files: WriteProjectFiles) => {
      write = files
      return Promise.resolve({ success: true })
    },
    trackRecentProject: () => Promise.resolve({ success: true }),
  } as unknown as ProjectPort
  const result = await executeSaveProject(store, port, capabilities)
  if (!result.success || !write) throw new Error('the project was not saved')
  return {
    files: new Map(write.pouFiles.map((file) => [file.relativePath, file.content])),
    deletions: write.deletions,
    write,
  }
}

function open(write: WriteProjectFiles, pouFiles = write.pouFiles): OpenPLCStore {
  const parsed = parseRawProjectFiles({
    projectPath: write.projectPath,
    projectJson: write.projectJson,
    deviceConfig: write.deviceConfig ?? '',
    pinMapping: write.pinMapping ?? '',
    libraryManifest: '',
    pouFiles,
    serverFiles: write.serverFiles,
    remoteDeviceFiles: write.remoteDeviceFiles,
    dataTypeFiles: write.dataTypeFiles,
    hmiFiles: write.hmiFiles,
  })
  expect(parsed.fatalErrors).toBeUndefined()
  const store = createTestStore()
  store.getState().sharedWorkspaceActions.handleOpenProjectResponse(parsed)
  return store
}

function setChart(store: OpenPLCStore, name: string, text: string) {
  store.getState().projectActions.updatePou({ name, content: { language: 'sfc', value: parseSfcChart(text) } })
}

/** Block dialog confirm. */
function createBlock(store: OpenPLCStore, block: SfcBlock, body?: string) {
  const state = store.getState()
  const type = block.kind === 'action' ? 'function-block' : 'function'
  expect(state.pouActions.create({ type, name: block.name, language: block.language }).ok).toBe(true)
  state.libraryActions.removeUserLibrary(block.name)
  expect(state.sfcBlockActions.create(block).ok).toBe(true)
  if (body !== undefined) {
    state.projectActions.updatePou({ name: block.name, content: { language: block.language, value: body } })
  }
}

function addVariable(store: OpenPLCStore, pou: string, name: string) {
  store.getState().projectActions.createVariable({
    data: {
      name,
      type: { definition: 'base-type', value: 'BOOL' },
      class: 'local',
      location: '',
      documentation: '',
      debug: false,
    },
    scope: 'local',
    associatedPou: pou,
  })
}

function buildProject(): OpenPLCStore {
  const store = createTestStore()
  const state = store.getState()
  state.pouActions.create({ type: 'program', name: 'main', language: 'st' })
  state.pouActions.create({ type: 'program', name: 'Mixer', language: 'sfc' })
  state.pouActions.create({ type: 'function-block', name: 'Lift', language: 'sfc' })
  state.pouActions.create({ type: 'program', name: 'Untouched', language: 'sfc' })
  for (const name of ['StartButton', 'InletValve', 'LevelHigh', 'Heater']) addVariable(store, 'Mixer', name)
  setChart(store, 'Mixer', MIXER_CHART)
  setChart(store, 'Lift', LIFT_CHART)
  createBlock(store, { kind: 'action', name: 'StartAgitator', language: 'st', pou: 'Mixer' }, 'Agitator := TRUE;')
  createBlock(
    store,
    { kind: 'transition', name: 'TempReached', language: 'st', pou: 'Mixer' },
    'TempReached := Temperature >= 80.0;',
  )
  createBlock(store, { kind: 'transition', name: 'Jammed', language: 'ld', pou: 'Mixer' })
  createBlock(store, { kind: 'action', name: 'Hold', language: 'il', pou: 'Lift' }, 'LD TRUE\nST Brake')
  return store
}

const chartText = (store: OpenPLCStore, name: string): string => {
  const pou = store.getState().project.data.pous.find((candidate) => candidate.name === name)
  return printSfcChart(pou?.body.value as Parameters<typeof printSfcChart>[0])
}

describe('saving and opening projects with SFC POUs', () => {
  it('writes each SFC POU as a folder holding its chart and its blocks', async () => {
    const { files } = await save(buildProject())

    expect([...files.keys()].sort()).toEqual([
      'pous/function-blocks/Lift/Hold.il',
      'pous/function-blocks/Lift/Lift.sfc',
      'pous/programs/Mixer/Jammed.ld',
      'pous/programs/Mixer/Mixer.sfc',
      'pous/programs/Mixer/StartAgitator.st',
      'pous/programs/Mixer/TempReached.st',
      'pous/programs/Untouched/Untouched.sfc',
      'pous/programs/main.st',
    ])
    expect(files.get('pous/programs/Mixer/Mixer.sfc')).toBe(
      [
        'PROGRAM Mixer',
        '  VAR',
        '    StartButton : BOOL;',
        '    InletValve : BOOL;',
        '    LevelHigh : BOOL;',
        '    Heater : BOOL;',
        '    Idle : SFC_STEP := (_X := TRUE, _FIRST := TRUE);',
        '    Filling : SFC_STEP;',
        '    Mixing : SFC_STEP;',
        '    Heating : SFC_STEP;',
        '    Alarm : SFC_STEP;',
        '    Draining : SFC_STEP;',
        '    _StartAgitator : SFC_ACTION;',
        '  END_VAR',
        '',
        MIXER_CHART,
        '',
        'END_PROGRAM',
      ].join('\n'),
    )
    expect(files.get('pous/programs/Mixer/StartAgitator.st')).toBe(
      "{attribute 'sfc_parent' := 'Mixer'}\nACTION StartAgitator\n\nAgitator := TRUE;\n\nEND_ACTION",
    )
    expect(files.get('pous/programs/Mixer/TempReached.st')).toBe(
      "{attribute 'sfc_parent' := 'Mixer'}\nTRANSITION TempReached\n\nTempReached := Temperature >= 80.0;\n\nEND_TRANSITION",
    )
    expect(files.get('pous/programs/Mixer/Jammed.ld')).toMatch(
      /^\{attribute 'sfc_parent' := 'Mixer'\}\nTRANSITION Jammed\n\n\{[\s\S]*"rungs"[\s\S]*\}\n\nEND_TRANSITION$/,
    )
    expect(files.get('pous/programs/Untouched/Untouched.sfc')).toContain(
      '  VAR\n    Init : SFC_STEP := (_X := TRUE, _FIRST := TRUE);\n  END_VAR\n\nINITIAL_STEP Init\nTRANSITION := TRUE;\nJUMP Init',
    )
  })

  it('opens what it saved and saves the same bytes again', async () => {
    const first = await save(buildProject())
    const reopened = open(first.write)
    const state = reopened.getState()

    expect(chartText(reopened, 'Mixer')).toBe(MIXER_CHART)
    expect(chartText(reopened, 'Lift')).toBe(LIFT_CHART)
    expect([...state.sfcBlocks].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { kind: 'action', name: 'Hold', language: 'il', pou: 'Lift' },
      { kind: 'transition', name: 'Jammed', language: 'ld', pou: 'Mixer' },
      { kind: 'action', name: 'StartAgitator', language: 'st', pou: 'Mixer' },
      { kind: 'transition', name: 'TempReached', language: 'st', pou: 'Mixer' },
    ])
    const tempReached = state.project.data.pous.find((pou) => pou.name === 'TempReached')
    expect(tempReached).toMatchObject({
      pouType: 'function',
      interface: { returnType: 'BOOL', variables: [] },
      body: { language: 'st', value: 'TempReached := Temperature >= 80.0;' },
    })
    expect(state.project.data.pous.find((pou) => pou.name === 'Mixer')?.interface?.variables).toHaveLength(11)
    // Blocks not offered to other POUs; plain FBs are.
    expect(state.libraries.user.map((library) => library.name)).toEqual(['Lift'])
    expect(state.ladderFlows.map((flow) => flow.name)).toEqual(['Jammed'])

    const second = await save(reopened)
    expect(Object.fromEntries(second.files)).toEqual(Object.fromEntries(first.files))
    expect(second.write.projectJson).toBe(first.write.projectJson)
    expect(second.deletions).toEqual([])

    const third = await save(open(second.write))
    expect(Object.fromEntries(third.files)).toEqual(Object.fromEntries(first.files))
  })

  it('loads files of a folder without a chart as POUs and names block owners as their POU does', async () => {
    const { write } = await save(buildProject())
    const main = write.pouFiles.find((file) => file.relativePath === 'pous/programs/main.st')?.content ?? ''
    const pouFiles = [
      ...write.pouFiles.map((file) => ({
        ...file,
        relativePath: file.relativePath.replace(/^pous\/programs\/Mixer\/(Mixer\.sfc)?/, (_, chart?: string) =>
          chart ? 'pous/programs/mixer/mixer.sfc' : 'pous/programs/mixer/',
        ),
      })),
      { relativePath: 'pous/programs/Extra/Helper.st', content: main.replace(/\bmain\b/, 'Helper') },
    ]
    const state = open(write, pouFiles).getState()

    expect(state.project.data.pous.map((pou) => pou.name)).toContain('Helper')
    expect(
      state.sfcBlocks
        .filter((block) => block.pou === 'Mixer')
        .map((block) => block.name)
        .sort(),
    ).toEqual(['Jammed', 'StartAgitator', 'TempReached'])
  })

  it("creates, edits and deletes a block's variables in its chart", () => {
    const store = buildProject()
    const variablesOf = (name: string) =>
      store
        .getState()
        .project.data.pous.find((pou) => pou.name === name)
        ?.interface?.variables.map((variable) => variable.name) ?? []
    addVariable(store, 'Jammed', 'Sensor')
    expect(variablesOf('Mixer')).toContain('Sensor')
    expect(variablesOf('Jammed')).toEqual([])

    const actions = store.getState().projectActions
    const row = variablesOf('Mixer').indexOf('Sensor')
    expect(
      actions.updateVariable({ scope: 'local', associatedPou: 'Jammed', rowId: row, data: { name: 'Probe' } }).ok,
    ).toBe(true)
    expect(variablesOf('Mixer')).toContain('Probe')
    expect(
      actions.deleteVariable({ scope: 'local', associatedPou: 'Jammed', variableName: 'Probe', rowId: row }).ok,
    ).toBe(true)
    expect(variablesOf('Mixer')).not.toContain('Probe')
  })

  it('reads the same project from the nested folders of the web envelope', async () => {
    const first = await save(buildProject())
    const envelope = envelopeFromWriteProjectFiles(first.write)

    expect(Object.keys(envelope.pous.programs).sort()).toEqual(['Mixer', 'Untouched', 'main.st'])
    expect(Object.keys(envelope.pous.programs.Mixer).sort()).toEqual([
      'Jammed.ld',
      'Mixer.sfc',
      'StartAgitator.st',
      'TempReached.st',
    ])
    const sent = JSON.parse(JSON.stringify(envelope)) as typeof envelope
    const second = await save(open(first.write, apiFilesToRaw('project', sent).pouFiles))
    expect(Object.fromEntries(second.files)).toEqual(Object.fromEntries(first.files))
  })

  it('saves one file to its place in the folder', async () => {
    const store = buildProject()
    const written: Array<[string, string]> = []
    const port = {
      saveFile: (path: string, content: string) => {
        written.push([path, content])
        return Promise.resolve({ success: true })
      },
    } as unknown as ProjectPort
    const root = store.getState().project.meta.path

    for (const name of ['Mixer', 'TempReached']) {
      expect((await executeSaveFile(store, name, port, capabilities)).success).toBe(true)
    }

    expect(written.map(([path]) => path.slice(root.length).replace(/^\/+/, ''))).toEqual([
      'pous/programs/Mixer/Mixer.sfc',
      'pous/programs/Mixer/TempReached.st',
    ])
    expect(written[1][1]).toContain('END_TRANSITION')
  })

  it('moves the folder when an SFC POU is renamed and removes it when the POU is deleted', async () => {
    const store = open((await save(buildProject())).write)

    expect(store.getState().pouActions.rename('Mixer', 'Blender').ok).toBe(true)
    const renamed = await save(store)

    expect([...renamed.deletions].sort()).toEqual([
      'pous/programs/Mixer/Jammed.ld',
      'pous/programs/Mixer/Mixer.sfc',
      'pous/programs/Mixer/StartAgitator.st',
      'pous/programs/Mixer/TempReached.st',
    ])
    expect(renamed.files.get('pous/programs/Blender/Blender.sfc')).toContain(`PROGRAM Blender\n`)
    expect(renamed.files.get('pous/programs/Blender/TempReached.st')).toContain(
      "{attribute 'sfc_parent' := 'Blender'}\nTRANSITION",
    )
    expect(renamed.write.emptiedFolders).toEqual(['pous/programs/Mixer'])

    store.getState().pouActions.delete('Blender')
    const deleted = await save(store)

    expect([...deleted.deletions].sort()).toEqual([
      'pous/programs/Blender/Blender.sfc',
      'pous/programs/Blender/Jammed.ld',
      'pous/programs/Blender/StartAgitator.st',
      'pous/programs/Blender/TempReached.st',
    ])
    expect([...deleted.files.keys()].filter((path) => path.includes('Blender'))).toEqual([])
    expect(deleted.write.emptiedFolders).toEqual(['pous/programs/Blender'])
    expect(store.getState().sfcBlocks.map((block) => block.name)).toEqual(['Hold'])
    expect(
      store
        .getState()
        .project.data.pous.map((pou) => pou.name)
        .sort(),
    ).toEqual(['Hold', 'Lift', 'Untouched', 'main'])
  })

  it('renames a block in the chart that uses it and moves its file', async () => {
    const store = open((await save(buildProject())).write)

    expect(store.getState().pouActions.rename('TempReached', 'HotEnough').ok).toBe(true)
    expect(store.getState().pouActions.rename('StartAgitator', 'Stir').ok).toBe(true)
    const saved = await save(store)

    const chart = saved.files.get('pous/programs/Mixer/Mixer.sfc') ?? ''
    expect(chart).toContain('    TRANSITION HotEnough()\n')
    expect(chart).toContain('      D T#5s Stir()\n')
    expect(chart).not.toMatch(/TempReached|StartAgitator/)
    expect(saved.files.get('pous/programs/Mixer/HotEnough.st')).toContain('TRANSITION HotEnough\n')
    expect([...saved.deletions].sort()).toEqual([
      'pous/programs/Mixer/StartAgitator.st',
      'pous/programs/Mixer/TempReached.st',
    ])
    expect(saved.write.emptiedFolders).toBeUndefined()
  })

  it('renames a block that the chart names in another case', () => {
    const store = buildProject()
    setChart(store, 'Mixer', MIXER_CHART.replace('TRANSITION TempReached()', 'TRANSITION tempreached()'))

    expect(store.getState().pouActions.rename('TempReached', 'HotEnough').ok).toBe(true)
    expect(chartText(store, 'Mixer')).toContain('    TRANSITION HotEnough()\n')
  })

  it('duplicates an SFC POU with copies of its blocks', async () => {
    const store = buildProject()
    expect(store.getState().pouActions.duplicate('Mixer', 'Mixer_copy').ok).toBe(true)

    expect(store.getState().sfcBlocks.filter((block) => block.pou === 'Mixer_copy')).toEqual([
      { kind: 'action', name: 'StartAgitator_copy', language: 'st', pou: 'Mixer_copy' },
      { kind: 'transition', name: 'TempReached_copy', language: 'st', pou: 'Mixer_copy' },
      { kind: 'transition', name: 'Jammed_copy', language: 'ld', pou: 'Mixer_copy' },
    ])
    expect(chartText(store, 'Mixer_copy')).toBe(
      MIXER_CHART.replace('StartAgitator()', 'StartAgitator_copy()')
        .replace('TempReached()', 'TempReached_copy()')
        .replace('Jammed()', 'Jammed_copy()'),
    )
    expect(chartText(store, 'Mixer')).toBe(MIXER_CHART)
    const saved = await save(store)
    expect(saved.files.get('pous/programs/Mixer_copy/TempReached_copy.st')).toContain(
      "{attribute 'sfc_parent' := 'Mixer_copy'}\nTRANSITION TempReached_copy\n",
    )
    expect(store.getState().libraries.user.map((library) => library.name)).toEqual(['Lift'])
  })

  it('saves the same block file after a reopen when the body ends in blank lines', async () => {
    const store = buildProject()
    store.getState().projectActions.updatePou({
      name: 'StartAgitator',
      content: { language: 'st', value: '\n  Agitator := TRUE;\n\n' },
    })
    const first = await save(store)
    const second = await save(open(first.write))
    const path = 'pous/programs/Mixer/StartAgitator.st'
    expect(second.files.get(path)).toBe(first.files.get(path))
  })

  it('reads a block file changed outside the editor', async () => {
    const store = open((await save(buildProject())).write)
    const read = (content: string) =>
      resolveExternalBodyReload(
        store,
        { readFileContent: () => Promise.resolve({ success: true, content }) },
        { pouName: 'TempReached', filePath: 'pous/programs/Mixer/TempReached.st', language: 'st', pouType: 'function' },
      )

    expect(await read('TRANSITION TempReached\n\nTempReached := Temperature >= 95.0;\n\nEND_TRANSITION')).toEqual({
      kind: 'apply',
      body: 'TempReached := Temperature >= 95.0;',
    })
    expect((await read('FUNCTION TempReached : BOOL\nEND_FUNCTION')).kind).toBe('parse-failed')
  })

  it('reads a chart file changed outside the editor and leaves its own save alone', async () => {
    const saved = await save(buildProject())
    const store = open(saved.write)
    const onDisk = saved.files.get('pous/programs/Mixer/Mixer.sfc') ?? ''
    const reload = (content: string) =>
      reloadSfcPouFromExternalChange(
        store,
        { readFileContent: () => Promise.resolve({ success: true, content }) } as unknown as ProjectPort,
        'Mixer',
      )

    expect(await reload(onDisk)).toEqual({ kind: 'unchanged' })
    expect(await reload(onDisk.replace('STEP Draining', 'STEP Emptying'))).toEqual({ kind: 'applied' })
    expect(chartText(store, 'Mixer')).toBe(MIXER_CHART.replace('STEP Draining', 'STEP Emptying'))

    const broken = await reload(onDisk.replace('STEP Draining', 'MACRO Draining'))
    expect(broken).toMatchObject({ kind: 'parse-failed' })
    expect(chartText(store, 'Mixer')).toContain('STEP Emptying')
  })

  it('opens the project empty when a chart file cannot be read', async () => {
    const { write } = await save(buildProject())
    const broken = write.pouFiles.map((file) =>
      file.relativePath.endsWith('Mixer.sfc')
        ? { ...file, content: file.content.replace('PARALLEL', 'PARALEL') }
        : file,
    )

    const parsed = parseRawProjectFiles({
      projectPath: write.projectPath,
      projectJson: write.projectJson,
      deviceConfig: '',
      pinMapping: '',
      libraryManifest: '',
      pouFiles: broken,
      serverFiles: [],
      remoteDeviceFiles: [],
      dataTypeFiles: [],
      hmiFiles: [],
    })

    expect(parsed.fatalErrors).toEqual([
      expect.stringMatching(
        /^POU "Mixer" \(pous\/programs\/Mixer\/Mixer\.sfc\) could not be parsed .*line 7, column 1/,
      ),
    ])
  })

  it('opens again a project whose chart and blocks hold END_PROGRAM in strings and comments, or a sharp s', async () => {
    const store = buildProject()
    setChart(
      store,
      'Mixer',
      MIXER_CHART.replace('P { FillCount := FillCount + 1; }', "P { Msg := 'END_PROGRAM'; (* END_PROGRAM *) }"),
    )
    setChart(store, 'Lift', LIFT_CHART.replace('EXIT Brake', "EXIT { Msg := 'END_FUNCTION_BLOCK'; }"))
    store.getState().projectActions.updatePou({
      name: 'StartAgitator',
      content: { language: 'st', value: '(* Größe prüfen *)\nAgitator := TRUE;' },
    })
    const first = await save(store)
    const reopened = open(first.write)
    expect(chartText(reopened, 'Mixer')).toContain("P { Msg := 'END_PROGRAM'; (* END_PROGRAM *) }")
    expect(chartText(reopened, 'Lift')).toContain("EXIT { Msg := 'END_FUNCTION_BLOCK'; }")
    const second = await save(reopened)
    const block = 'pous/programs/Mixer/StartAgitator.st'
    expect(second.files.get(block)).toBe(first.files.get(block))
  })

  it('points a copied or renamed transition block at its own name', () => {
    const store = buildProject()
    const body = (name: string) => store.getState().project.data.pous.find((pou) => pou.name === name)?.body.value
    expect(store.getState().pouActions.duplicate('Mixer', 'Mixer_copy').ok).toBe(true)
    expect(body('TempReached_copy')).toBe('TempReached_copy := Temperature >= 80.0;')
    expect(store.getState().pouActions.rename('TempReached', 'HotEnough').ok).toBe(true)
    expect(body('HotEnough')).toBe('HotEnough := Temperature >= 80.0;')
  })

  it('undoes a chart edit with the blocks it rewrote, and keeps the step and action variables in line', () => {
    const store = buildProject()
    createBlock(store, { kind: 'transition', name: 'LdReady', language: 'ld', pou: 'Mixer' })
    store
      .getState()
      .ladderFlowActions.startLadderRung({ editorName: 'LdReady', rungId: 'rung-1', defaultBounds: [600, 200] })
    store.getState().ladderFlowActions.setNodes({
      editorName: 'LdReady',
      rungId: 'rung-1',
      nodes: [
        {
          id: 'contact',
          type: 'contact',
          position: { x: 0, y: 0 },
          draggable: true,
          selectable: true,
          data: { variable: { name: 'Draining.X' } },
        },
      ],
    })
    const contact = () => {
      const data = store.getState().ladderFlows.find((flow) => flow.name === 'LdReady')?.rungs[0]?.nodes[0]?.data
      const variable: unknown = typeof data === 'object' && data !== null ? Reflect.get(data, 'variable') : undefined
      return typeof variable === 'object' && variable !== null ? Reflect.get(variable, 'name') : undefined
    }
    const pous = () => store.getState().project.data.pous
    const variableNames = () =>
      pous()
        .find((pou) => pou.name === 'Mixer')
        ?.interface?.variables.map((variable) => variable.name) ?? []
    const body = (name: string) => pous().find((pou) => pou.name === name)?.body.value
    const capture = (linked: string[]) => {
      const mixer = pous().find((pou) => pou.name === 'Mixer')
      store.getState().snapshotActions.pushToHistory('Mixer', {
        variables: mixer?.interface?.variables ?? [],
        body: mixer?.body.value,
        linkedPous: linkedPous(store.getState(), linked),
      })
    }

    capture(['TempReached', 'LdReady'])
    setChart(store, 'Mixer', MIXER_CHART.replace('STEP Draining', 'STEP Emptying'))
    expect(renameInBlock(store.getState(), 'LdReady', 'Draining', 'Emptying')).toBe(true)
    expect(contact()).toBe('Emptying.X')
    store.getState().projectActions.updatePou({
      name: 'TempReached',
      content: { language: 'st', value: 'TempReached := Emptying.X;' },
    })
    createBlock(store, { kind: 'action', name: 'Rinse', language: 'st', pou: 'Mixer' })
    expect(variableNames()).toContain('_Rinse')

    store.getState().snapshotActions.undo('Mixer')
    expect(chartText(store, 'Mixer')).toContain('STEP Draining')
    expect(body('TempReached')).toBe('TempReached := Temperature >= 80.0;')
    expect(variableNames()).toContain('_Rinse')
    expect(variableNames()).not.toContain('Emptying')
    expect(contact()).toBe('Draining.X')

    store.getState().snapshotActions.redo('Mixer')
    expect(chartText(store, 'Mixer')).toContain('STEP Emptying')
    expect(body('TempReached')).toBe('TempReached := Emptying.X;')
    expect(contact()).toBe('Emptying.X')
  })

  it('keeps a hand edit made to a renamed block after the rename, and never restores into a POU that reuses its name', () => {
    const store = buildProject()
    const body = (name: string) => store.getState().project.data.pous.find((pou) => pou.name === name)?.body.value
    const renameStep = (block: string) => {
      const mixer = store.getState().project.data.pous.find((pou) => pou.name === 'Mixer')
      store.getState().snapshotActions.pushToHistory('Mixer', {
        variables: mixer?.interface?.variables ?? [],
        body: mixer?.body.value,
        linkedPous: linkedPous(store.getState(), [block]),
        linkedRevert: { from: 'Emptying', to: 'Draining' },
      })
      setChart(store, 'Mixer', MIXER_CHART.replace('STEP Draining', 'STEP Emptying'))
      renameInBlock(store.getState(), block, 'Draining', 'Emptying')
      store.getState().snapshotActions.recordLinkedExpected('Mixer')
    }
    const edit = (value: string) =>
      store.getState().projectActions.updatePou({ name: 'TempReached', content: { language: 'st', value } })

    edit('TempReached := Draining.X;')
    renameStep('TempReached')
    store.getState().snapshotActions.pushToHistory('TempReached', { variables: [], body: body('TempReached') })
    store.getState().snapshotActions.markSaved('TempReached')
    edit('TempReached := Emptying.X AND Ready;')
    store.getState().snapshotActions.undo('Mixer')
    expect(body('TempReached')).toBe('TempReached := Draining.X AND Ready;')
    expect(store.getState().undoRedo.TempReached?.savedAtDepth).toBeNull()
    store.getState().snapshotActions.redo('Mixer')
    expect(body('TempReached')).toBe('TempReached := Emptying.X AND Ready;')

    store.getState().snapshotActions.undo('Mixer')
    renameStep('TempReached')
    expect(store.getState().pouActions.rename('TempReached', 'Hot').ok).toBe(true)
    store.getState().snapshotActions.undo('Mixer')
    expect(body('Hot')).toBe('Hot := Draining.X AND Ready;')

    renameStep('Hot')
    store.getState().pouActions.delete('Hot')
    createBlock(store, { kind: 'transition', name: 'Hot', language: 'st', pou: 'Mixer' }, 'Hot := Emptying.X;')
    store.getState().snapshotActions.undo('Mixer')
    expect(body('Hot')).toBe('Hot := Emptying.X;')
  })

  it('renames the result node of an LD or FBD transition block', () => {
    const store = buildProject()
    const resultNode = (name: string) => ({
      id: `${name}-coil`,
      type: 'coil',
      position: { x: 0, y: 0 },
      data: { variable: { name } },
    })
    const variableName = (node: { data: unknown } | undefined): unknown => {
      const data = node?.data
      if (typeof data !== 'object' || data === null) return undefined
      const variable: unknown = Reflect.get(data, 'variable')
      return typeof variable === 'object' && variable !== null ? Reflect.get(variable, 'name') : undefined
    }
    createBlock(store, { kind: 'transition', name: 'LdReady', language: 'ld', pou: 'Mixer' })
    createBlock(store, { kind: 'transition', name: 'FbdReady', language: 'fbd', pou: 'Mixer' })
    const state = store.getState()
    state.ladderFlowActions.startLadderRung({ editorName: 'LdReady', rungId: 'rung-1', defaultBounds: [600, 200] })
    state.ladderFlowActions.setNodes({ editorName: 'LdReady', rungId: 'rung-1', nodes: [resultNode('LdReady')] })
    state.fbdFlowActions.setNodes({ editorName: 'FbdReady', nodes: [resultNode('FbdReady')] })

    expect(store.getState().pouActions.rename('LdReady', 'LdGo').ok).toBe(true)
    expect(store.getState().pouActions.rename('FbdReady', 'FbdGo').ok).toBe(true)

    const ld = store.getState().ladderFlows.find((flow) => flow.name === 'LdGo')
    const fbd = store.getState().fbdFlows.find((flow) => flow.name === 'FbdGo')
    expect(variableName(ld?.rungs[0]?.nodes[0])).toBe('LdGo')
    expect(variableName(fbd?.rung.nodes[0])).toBe('FbdGo')
  })

  it('marks the chart unsaved when adding an action block changes its declarations', async () => {
    const store = open((await save(buildProject())).write)
    expect(store.getState().fileActions.getSavedState({ name: 'Mixer' })).toBe(true)
    createBlock(store, { kind: 'action', name: 'Rinse', language: 'st', pou: 'Mixer' })
    expect(store.getState().fileActions.getSavedState({ name: 'Mixer' })).toBe(false)
  })
})
