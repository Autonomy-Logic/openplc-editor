// @vitest-environment node
/**
 * The unit test build of a project through the real transpiler and the real STruC++: a TEST that stores an enumerated
 * value read from a function block's VAR_OUTPUT or returned by its method reaches the toolchain.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { PLCDataType, PLCPou, PLCProjectData, PLCVariable } from '../../../../middleware/shared/ports/types'
import { loadStrucpp } from '../../library/strucpp-runtime'
import { transpileToSt } from '../../transpilers/st-transpiler'
import { fromPortShape } from '../../transpilers/transpile-from-port'
import type { WasmCompileRequest } from '../../wasm-toolchain/compile-to-wasm'
import { createUnitTestProgram } from '../unit-test-program'

const TEST_HEADER = readFileSync(
  join(__dirname, '../../../../../node_modules/strucpp/src/runtime/test/iec_test.hpp'),
  'utf8',
)

const variable = (name: string, variableClass: PLCVariable['class'], type: PLCVariable['type']): PLCVariable => ({
  name,
  class: variableClass,
  type,
  location: '',
  documentation: '',
})

const MODE: PLCDataType = {
  name: 'Mode',
  derivation: 'enumerated',
  values: [{ description: 'RED' }, { description: 'GREEN' }],
  initialValue: 'RED',
}

const lamp: PLCPou = {
  name: 'Lamp',
  pouType: 'function-block',
  interface: {
    variables: [
      variable('Go', 'input', { definition: 'base-type', value: 'BOOL' }),
      variable('Out', 'output', { definition: 'user-data-type', value: 'Mode' }),
    ],
  },
  body: {
    language: 'st',
    value:
      'METHOD PUBLIC Get : Mode\n  Get := Out;\nEND_METHOD\nIF Go THEN Out := Mode#GREEN; ELSE Out := Mode#RED; END_IF;',
  },
  documentation: '',
}

const main: PLCPou = {
  name: 'main',
  pouType: 'program',
  interface: {
    variables: [
      variable('lamp', 'local', { definition: 'derived', value: 'Lamp' }),
      variable('go', 'local', { definition: 'base-type', value: 'BOOL' }),
    ],
  },
  body: { language: 'st', value: 'lamp(Go := go);' },
  documentation: '',
}

const PROJECT: PLCProjectData = {
  dataTypes: [MODE],
  pous: [main, lamp],
  configurations: {
    resource: {
      tasks: [{ name: 'task0', triggering: 'Cyclic', interval: 'T#20ms', priority: 1 }],
      instances: [{ name: 'instance0', task: 'task0', program: 'main' }],
      globalVariables: [],
    },
  },
  libraries: [],
}

const TESTS = [
  {
    fileName: 'lamp.st',
    source: `TEST 'stores the enumerated output'
  VAR a : Lamp; o : Mode; END_VAR
  a(Go := TRUE);
  o := a.Out;
  ASSERT_TRUE(o = Mode#GREEN);
END_TEST

TEST 'stores the enumerated method result'
  VAR a : Lamp; r : Mode; END_VAR
  a(Go := TRUE);
  r := a.Get();
  ASSERT_TRUE(r = Mode#GREEN);
END_TEST
`,
  },
]

describe(`a TEST storing enumerated values of a project block, on STruC++ ${loadStrucpp().getVersion()}`, () => {
  it('passes the test analysis and hands the runner to the toolchain', async () => {
    const compiled: WasmCompileRequest[] = []
    const run = { stdout: '2 tests, 2 passed, 0 failed\n', stderr: '', exitCode: 0 }
    const unitTests = createUnitTestProgram({
      loadLibraries: () => Promise.resolve({ archives: [], missing: [] }),
      transpile: (projectData) => Promise.resolve(transpileToSt(fromPortShape(projectData))),
      readHeaders: () => Promise.resolve({ runtimeHeaders: {}, testHeader: TEST_HEADER }),
      compileToWasm: (request) => {
        compiled.push(request)
        return Promise.resolve({
          ok: true,
          wasm: new Uint8Array([0, 97, 115, 109]),
          stats: { units: 1, cached: 0 },
          diagnostics: [],
        })
      },
      run: () => Promise.resolve(run),
    })

    await expect(unitTests.runUnitTests({ projectData: PROJECT, tests: TESTS })).resolves.toEqual({ ok: true, ...run })
    expect(compiled).toHaveLength(1)
    const runner = Object.entries(compiled[0].files).find(([path]) => path.endsWith('test_main.cpp'))?.[1]
    expect(runner).toContain('stores the enumerated method result')
  })
})
