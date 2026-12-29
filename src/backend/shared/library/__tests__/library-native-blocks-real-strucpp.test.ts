// @vitest-environment node
/**
 * A project using a library with a C++ block and an ST block, through the real transpiler and the real STruC++:
 * the program check (`openplc build --check`) and the build chain up to `strucpp.compile`.
 */
import type { StlibArchiveDTO } from '../../../../middleware/shared/ports/library-port'
import type { PLCPou, PLCProjectData, PLCVariable } from '../../../../middleware/shared/ports/types'
import { unitTestPous } from '../../testing/strucpp-unit-tests'
import { createUnitTestProgram } from '../../testing/unit-test-program'
import { transpileToSt } from '../../transpilers/st-transpiler'
import { fromPortShape } from '../../transpilers/transpile-from-port'
import { preprocessPous } from '../../utils/PLC/preprocess-pous'
import { findLibraryBlockNameClashes, graftLibraryBlocks, injectLibraryBlocks } from '../inject-library-blocks'
import { runProgramBuildPipeline } from '../program-build-pipeline'
import { stlibArchiveFromText } from '../stlib-archive-json'
import { loadStrucpp } from '../strucpp-runtime'

const LIBRARY = 'network-tools'

const TCP_CLIENT_CPP = `(* Opens a socket *)
FUNCTION_BLOCK TCP_CLIENT
VAR_INPUT
  CONNECT : BOOL;
  PORT : INT;
END_VAR
VAR_OUTPUT
  CONNECTED : BOOL;
END_VAR
void setup() {}
void loop() { CONNECTED = CONNECT; }
END_FUNCTION_BLOCK
`

const SCALE_ST = `FUNCTION_BLOCK SCALE_ST
VAR_INPUT IN : INT; END_VAR
VAR_OUTPUT OUT : INT; END_VAR
OUT := IN * 2;
END_FUNCTION_BLOCK
`

/** The library as an installed archive: built by STruC++, then read back from text as the editors read it. */
function buildLibrary(): StlibArchiveDTO {
  const built = loadStrucpp().compileStlib(
    [
      { fileName: 'TCP_CLIENT.cpp', source: TCP_CLIENT_CPP },
      { fileName: 'SCALE_ST.st', source: SCALE_ST },
    ],
    { name: LIBRARY, version: '1.0.0', namespace: 'network_tools' },
  )
  if (!built.success) throw new Error(`library build failed: ${JSON.stringify(built.errors)}`)
  const archive = stlibArchiveFromText(JSON.stringify(built.archive))
  if (archive === null) throw new Error('the built archive does not read back')
  return archive
}

const variable = (name: string, type: string, definition: 'base-type' | 'derived'): PLCVariable => ({
  name,
  class: 'local',
  type: { definition, value: type },
  location: '',
  documentation: '',
})

const MAIN_VARIABLES: PLCVariable[] = [
  variable('client', 'TCP_CLIENT', 'derived'),
  variable('scaler', 'SCALE_ST', 'derived'),
  variable('go', 'BOOL', 'base-type'),
  variable('linked', 'BOOL', 'base-type'),
  variable('scaled', 'INT', 'base-type'),
]

const stMain: PLCPou = {
  name: 'main',
  pouType: 'program',
  interface: { variables: MAIN_VARIABLES },
  body: {
    language: 'st',
    value:
      'client(CONNECT := go, PORT := 502);\nlinked := client.CONNECTED;\nscaler(IN := 3);\nscaled := scaler.OUT;\n',
  },
  documentation: '',
}

const ldBlock = (
  id: string,
  typeName: string,
  instance: string,
  pins: Array<[string, 'input' | 'output', string]>,
) => ({
  id,
  type: 'block',
  position: { x: 200, y: 40 },
  data: {
    numericId: id,
    executionOrder: 0,
    executionControl: false,
    variable: { name: instance },
    variant: {
      name: typeName,
      type: 'function-block',
      extensible: false,
      variables: pins.map(([name, pinClass, type]) => ({
        name,
        class: pinClass,
        type: { definition: 'base-type', value: type },
      })),
    },
  },
})

const ldVariable = (id: string, variant: 'input' | 'output', name: string) => ({
  id,
  type: 'variable',
  position: { x: 20, y: 40 },
  data: { variant, variable: { name }, executionOrder: 0, numericId: id },
})

const edge = (
  id: string,
  source: string,
  target: string,
  sourceHandle: string | null,
  targetHandle: string | null,
) => ({
  id,
  source,
  target,
  sourceHandle,
  targetHandle,
})

const ldMain: PLCPou = {
  name: 'main',
  pouType: 'program',
  interface: { variables: MAIN_VARIABLES },
  body: {
    language: 'ld',
    value: {
      rungs: [
        {
          id: 'rung-client',
          comment: '',
          reactFlowViewport: [800, 200],
          nodes: [
            { id: 'L1', type: 'powerRail', position: { x: 0, y: 40 }, data: { variant: 'left' } },
            ldVariable('101', 'input', 'go'),
            ldVariable('102', 'input', '502'),
            ldBlock('103', 'TCP_CLIENT', 'client', [
              ['CONNECT', 'input', 'BOOL'],
              ['PORT', 'input', 'INT'],
              ['CONNECTED', 'output', 'BOOL'],
            ]),
            {
              id: '104',
              type: 'coil',
              position: { x: 400, y: 40 },
              data: { variant: 'default', variable: { name: 'linked' }, executionOrder: 0, numericId: '104' },
            },
            { id: 'R1', type: 'powerRail', position: { x: 600, y: 40 }, data: { variant: 'right' } },
          ],
          edges: [
            edge('e1', '101', '103', null, 'CONNECT'),
            edge('e2', '102', '103', null, 'PORT'),
            edge('e3', '103', '104', 'CONNECTED', null),
            edge('e4', '104', 'R1', null, null),
          ],
        },
        {
          id: 'rung-scaler',
          comment: '',
          reactFlowViewport: [800, 200],
          nodes: [
            ldVariable('201', 'input', '3'),
            ldBlock('202', 'SCALE_ST', 'scaler', [
              ['IN', 'input', 'INT'],
              ['OUT', 'output', 'INT'],
            ]),
            ldVariable('203', 'output', 'scaled'),
          ],
          edges: [edge('e5', '201', '202', null, 'IN'), edge('e6', '202', '203', 'OUT', null)],
        },
      ],
    },
  },
  documentation: '',
}

const projectWith = (pous: PLCPou[]): PLCProjectData => ({
  dataTypes: [],
  pous,
  configurations: {
    resource: {
      tasks: [{ name: 'task0', triggering: 'Cyclic', interval: 'T#20ms', priority: 1 }],
      instances: [{ name: 'instance0', task: 'task0', program: 'main' }],
      globalVariables: [],
    },
  },
  libraries: [{ name: LIBRARY, version: '1.0.0' }],
})

/** `createUnitTestProgram` with the real transpiler; the wasm steps are not reached by `checkProgram`. */
const programCheck = (archives: StlibArchiveDTO[]) =>
  createUnitTestProgram({
    loadLibraries: () => Promise.resolve({ archives, missing: [] }),
    transpile: (projectData) => Promise.resolve(transpileToSt(fromPortShape(projectData))),
    readHeaders: () => Promise.reject(new Error('not used by checkProgram')),
    compileToWasm: () => Promise.reject(new Error('not used by checkProgram')),
    run: () => Promise.reject(new Error('not used by checkProgram')),
  })

/** The build chain both platforms run: graft, preprocess, transpile, then the program build pipeline. */
function buildProgram(projectData: PLCProjectData, archives: StlibArchiveDTO[], isSimulator: boolean) {
  const grafted = graftLibraryBlocks(projectData, archives)
  if ('error' in grafted) return { stage: 'graft', error: grafted.error }
  const errors: string[] = []
  const preprocessed = preprocessPous(
    grafted.projectData,
    isSimulator,
    (level, message) => {
      if (level === 'error') errors.push(message)
    },
    undefined,
    archives.map((archive) => ({ functionBlocks: archive.manifest.functionBlocks })),
  )
  if (preprocessed.validationFailed)
    return { stage: 'preprocess', error: preprocessed.validationError ?? errors.join('\n') }
  const transpiled = transpileToSt(fromPortShape(preprocessed.projectData))
  if (transpiled.programSt === null || transpiled.errors.length > 0) {
    return { stage: 'transpile', error: transpiled.errors.join('\n') }
  }
  const result = runProgramBuildPipeline({
    source: transpiled.programSt,
    md5: '0123456789abcdef0123456789abcdef',
    pous: unitTestPous(preprocessed.projectData.pous),
    libraries: archives,
    missingLibraries: [],
    hasCBlocks: (preprocessed.projectData.originalCppPous?.length ?? 0) > 0,
  })
  return {
    stage: 'compile',
    success: result.success,
    errors: result.errors.map((diagnostic) => diagnostic.formatted),
    programSt: transpiled.programSt,
  }
}

const CLASH = `FUNCTION_BLOCK 'TCP_CLIENT' has the name of a function block of library '${LIBRARY}'; rename it.`

/** Same interface as the library block, so only the name check stops it from replacing that block. */
const ownTcpClient: PLCPou = {
  name: 'TCP_CLIENT',
  pouType: 'function-block',
  interface: {
    variables: [
      { ...variable('CONNECT', 'BOOL', 'base-type'), class: 'input' },
      { ...variable('PORT', 'INT', 'base-type'), class: 'input' },
      { ...variable('CONNECTED', 'BOOL', 'base-type'), class: 'output' },
    ],
  },
  body: { language: 'st', value: 'CONNECTED := CONNECT;' },
  documentation: '',
}

describe(`a library with a C++ block and an ST block, on STruC++ ${loadStrucpp().getVersion()}`, () => {
  const archives = [buildLibrary()]

  it('ships the C++ block as a native block and the ST block compiled', () => {
    const blocks = archives[0].manifest.functionBlocks.map((block) => [block.name, block.implementation ?? 'st'])
    expect(blocks).toEqual([
      ['SCALE_ST', 'st'],
      ['TCP_CLIENT', 'cpp'],
    ])
  })

  describe.each([
    ['an ST program', stMain],
    ['a Ladder program', ldMain],
  ])('%s using both blocks', (_label, main) => {
    const project = projectWith([main])

    it('passes the program check', async () => {
      await expect(programCheck(archives).checkProgram({ projectData: project })).resolves.toEqual({
        ok: true,
        standIns: ['TCP_CLIENT'],
      })
    })

    it.each([
      ['a target build', false],
      ['a simulator build', true],
    ])('compiles in %s', (_target, isSimulator) => {
      const built = buildProgram(project, archives, isSimulator)
      expect(built).toMatchObject({ stage: 'compile', success: true, errors: [] })
      expect(built.programSt).toContain('client(')
      expect(built.programSt).toContain('scaler(')
    })
  })

  it('fails the program check on a project function block named like the C++ block', async () => {
    const project = projectWith([stMain, ownTcpClient])
    await expect(programCheck(archives).checkProgram({ projectData: project })).resolves.toEqual({
      ok: false,
      stage: 'program',
      output: CLASH,
    })
  })

  it.each([false, true])('fails the build (simulator: %s) on a project function block named like it', (isSimulator) => {
    expect(buildProgram(projectWith([stMain, ownTcpClient]), archives, isSimulator)).toEqual({
      stage: 'graft',
      error: CLASH,
    })
  })

  it('names a FUNCTION or PROGRAM of that name, compared without case', () => {
    const fn: PLCPou = { ...ownTcpClient, name: 'Tcp_Client', pouType: 'function' }
    expect(findLibraryBlockNameClashes(projectWith([stMain, fn]), archives)).toEqual([
      `FUNCTION 'Tcp_Client' has the name of a function block of library '${LIBRARY}'; rename it.`,
    ])
    const program: PLCPou = { ...stMain, name: 'tcp_client' }
    expect(findLibraryBlockNameClashes(projectWith([program]), archives)).toEqual([
      `PROGRAM 'tcp_client' has the name of a function block of library '${LIBRARY}'; rename it.`,
    ])
  })

  it('does not report a project POU named like the library ST block', () => {
    const own: PLCPou = { ...ownTcpClient, name: 'SCALE_ST' }
    expect(findLibraryBlockNameClashes(projectWith([stMain, own]), archives)).toEqual([])
  })

  it('never reports the stub it grafts for the C++ block', () => {
    const grafted = injectLibraryBlocks(projectWith([stMain]), archives)
    expect(grafted.pous.map((pou) => pou.name)).toEqual(['main', 'TCP_CLIENT'])
    expect(findLibraryBlockNameClashes(grafted, archives)).toEqual([])
    const again = graftLibraryBlocks(grafted, archives)
    expect('error' in again ? again.error : again.projectData.pous.map((pou) => pou.name)).toEqual([
      'main',
      'TCP_CLIENT',
    ])
  })
})
