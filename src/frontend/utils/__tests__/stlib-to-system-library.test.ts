import type { StlibArchiveDTO } from '../../../middleware/shared/ports/library-port'
import { libraryPouRequirements } from '../../../middleware/shared/utils/library/pou-requirements'
import {
  projectPlcLibraries,
  projectSystemLibraries,
  stlibsToSystemLibraries,
  stlibToSystemLibrary,
} from '../stlib-to-system-library'
import { manifestEnum, manifestMember } from './fixtures/library-enums'
import { manifestField, manifestStruct } from './fixtures/library-structs'

function makeArchive(overrides: Partial<StlibArchiveDTO['manifest']> = {}): StlibArchiveDTO {
  return {
    manifest: {
      name: 'test',
      version: '1.0.0',
      namespace: 'test',
      isBuiltin: false,
      functions: [],
      functionBlocks: [],
      types: [],
      ...overrides,
    },
  }
}

describe('stlibToSystemLibrary — functions', () => {
  it('synthesises an OUT pin from the returnType so blocks render uniformly', () => {
    const lib = stlibToSystemLibrary(
      makeArchive({
        functions: [
          {
            name: 'ADD',
            returnType: 'INT',
            parameters: [
              { name: 'a', type: 'INT', direction: 'input' },
              { name: 'b', type: 'INT', direction: 'input' },
            ],
          },
        ],
      }),
    )

    expect(lib.pous).toHaveLength(1)
    const fn = lib.pous[0]
    expect(fn.type).toBe('function')
    expect(fn.variables).toHaveLength(3)
    expect(fn.variables[2]).toEqual({ name: 'OUT', class: 'output', type: { definition: 'base-type', value: 'INT' } })
    expect(fn.extensible).toBe(false)
  })

  it('flags variadic functions as extensible', () => {
    const lib = stlibToSystemLibrary(
      makeArchive({
        functions: [
          {
            name: 'AND',
            returnType: 'BOOL',
            parameters: [{ name: 'a', type: 'BOOL', direction: 'input' }],
            variadic: { minArgs: 2 },
          },
        ],
      }),
    )

    expect(lib.pous[0].extensible).toBe(true)
  })

  it('encodes generic types with definition=generic-type', () => {
    const lib = stlibToSystemLibrary(
      makeArchive({
        functions: [
          {
            name: 'MUX',
            returnType: 'ANY',
            parameters: [{ name: 'k', type: 'INT', direction: 'input' }],
          },
        ],
      }),
    )

    expect(lib.pous[0].variables[1].type).toEqual({ definition: 'generic-type', value: 'ANY' })
  })

  it('falls back to derived-type for unknown type names', () => {
    const lib = stlibToSystemLibrary(
      makeArchive({
        functions: [
          {
            name: 'fn',
            returnType: 'MY_STRUCT',
            parameters: [],
          },
        ],
      }),
    )

    expect(lib.pous[0].variables[0]).toEqual({
      name: 'OUT',
      class: 'output',
      type: { definition: 'derived-type', value: 'MY_STRUCT' },
    })
  })
})

describe('stlibToSystemLibrary — function blocks', () => {
  it('maps inputs/outputs/inouts to the editor variable classes', () => {
    const lib = stlibToSystemLibrary(
      makeArchive({
        functionBlocks: [
          {
            name: 'TANK',
            inputs: [{ name: 'level', type: 'REAL' }],
            outputs: [{ name: 'ready', type: 'BOOL' }],
            inouts: [{ name: 'cfg', type: 'INT' }],
          },
        ],
      }),
    )

    const fb = lib.pous[0]
    expect(fb.type).toBe('function-block')
    expect(fb.variables.map((v) => v.class)).toEqual(['input', 'output', 'inOut'])
  })
})

describe('stlibToSystemLibrary — native (C/C++, Python) blocks', () => {
  const nativeArchive = (
    blocks: Array<{ name: string; implementation: 'cpp' | 'python'; sourceFile?: string; documentation?: string }>,
    sources: Array<{ fileName: string; source: string }>,
  ): StlibArchiveDTO =>
    ({
      manifest: {
        name: 'mylib',
        version: '1.0.0',
        namespace: 'mylib',
        isBuiltin: false,
        functions: [],
        functionBlocks: blocks.map((b) => ({
          name: b.name,
          inputs: [{ name: 'pin', type: 'INT' }],
          outputs: [{ name: 'angle', type: 'INT' }],
          inouts: [{ name: 'state', type: 'BOOL' }],
          implementation: b.implementation,
          sourceFile: b.sourceFile ?? `${b.name}.${b.implementation === 'cpp' ? 'cpp' : 'py'}`,
          ...(b.documentation !== undefined ? { documentation: b.documentation } : {}),
        })),
        types: [],
      },
      sources,
    }) as unknown as StlibArchiveDTO

  it('surfaces a C++ block under its own name, with its authored source as the body', () => {
    const lib = stlibToSystemLibrary(
      nativeArchive(
        [{ name: 'Servo', implementation: 'cpp', documentation: 'A servo motor block' }],
        [{ fileName: 'Servo.cpp', source: 'void setup(){}void loop(){}' }],
      ),
    )

    expect(lib.pous).toHaveLength(1)
    const block = lib.pous[0]
    // One name across the whole system: the graft synthesizes a POU under
    // exactly this name and `resolveFunctionBlockPins` looks it up by it, so
    // a block inserted from the tree resolves its pins. No library prefix —
    // that namespace was private to the graft and broke both.
    expect(block.name).toBe('Servo')
    expect(block.type).toBe('function-block')
    expect(block.language).toBe('cpp')
    expect(block.body).toBe('void setup(){}void loop(){}')
    expect(block.documentation).toBe('A servo motor block')
    expect(block.variables.map((v) => v.class)).toEqual(['input', 'output', 'inOut'])
  })

  it('surfaces a Python block as a python POU', () => {
    const lib = stlibToSystemLibrary(
      nativeArchive(
        [{ name: 'Scale', implementation: 'python' }],
        [{ fileName: 'Scale.py', source: 'def block_loop():\n    pass' }],
      ),
    )
    expect(lib.pous[0].name).toBe('Scale')
    expect(lib.pous[0].language).toBe('python')
    expect(lib.pous[0].body).toBe('def block_loop():\n    pass')
  })

  it('resolves the body via sourceFile rather than guessing from the block name', () => {
    const lib = stlibToSystemLibrary(
      nativeArchive(
        [{ name: 'Block', implementation: 'cpp', sourceFile: 'renamed.cpp' }],
        [{ fileName: 'renamed.cpp', source: 'void loop(){}' }],
      ),
    )
    expect(lib.pous[0].body).toBe('void loop(){}')
  })

  it('leaves the body empty when the archive has no matching source', () => {
    const lib = stlibToSystemLibrary(nativeArchive([{ name: 'Gone', implementation: 'cpp' }], []))
    expect(lib.pous[0].body).toBe('')
  })

  it('uses an empty documentation string when the block omits one', () => {
    const lib = stlibToSystemLibrary(
      nativeArchive([{ name: 'Bare', implementation: 'cpp' }], [{ fileName: 'Bare.cpp', source: 'x' }]),
    )
    expect(lib.pous[0].documentation).toBe('')
  })

  it('leaves ordinary ST blocks unprefixed and marked st', () => {
    const archive = {
      manifest: {
        name: 'mylib',
        version: '1.0.0',
        namespace: 'mylib',
        isBuiltin: false,
        functions: [],
        functionBlocks: [{ name: 'ST_ADD', inputs: [], outputs: [], inouts: [] }],
        types: [],
      },
    } as unknown as StlibArchiveDTO

    const lib = stlibToSystemLibrary(archive)
    expect(lib.pous[0].name).toBe('ST_ADD')
    expect(lib.pous[0].language).toBe('st')
    expect(lib.pous[0].body).toBe('')
  })
})

describe('stlibToSystemLibrary — manifest passthrough', () => {
  it('surfaces displayName when set', () => {
    const lib = stlibToSystemLibrary(makeArchive({ displayName: 'My Library' }))
    expect(lib.displayName).toBe('My Library')
  })

  it('omits displayName when manifest has none', () => {
    const lib = stlibToSystemLibrary(makeArchive())
    expect(lib.displayName).toBeUndefined()
  })
})

describe('stlibToSystemLibrary — STRUCT types', () => {
  it('converts each STRUCT with its base, user-data and array fields', () => {
    const lib = stlibToSystemLibrary(
      makeArchive({
        types: [
          manifestStruct('ST_MIX', [
            manifestField('X', 'INT'),
            manifestField('INNER', 'ST_A'),
            {
              name: 'BUF',
              type: '__INLINE_ARRAY_INT',
              arrayDimensions: [
                { start: 0, end: 9 },
                { start: 1, end: 2 },
              ],
              elementTypeName: 'INT',
            },
          ]),
          { name: 'E_MODE', kind: 'enum' },
        ],
      }),
    )

    expect(lib).toEqual(
      expect.objectContaining({
        structs: [
          {
            name: 'ST_MIX',
            fields: [
              { name: 'X', type: { definition: 'base-type', value: 'INT' } },
              { name: 'INNER', type: { definition: 'user-data-type', value: 'ST_A' } },
              {
                name: 'BUF',
                type: {
                  definition: 'array',
                  value: 'ARRAY[0..9, 1..2] OF INT',
                  data: {
                    baseType: { definition: 'base-type', value: 'INT' },
                    dimensions: [{ dimension: '0..9' }, { dimension: '1..2' }],
                  },
                },
              },
            ],
          },
        ],
      }),
    )
  })

  it('drops a field with a bad name, type or array shape and still loads the rest (AS2)', () => {
    const lib = stlibToSystemLibrary(
      makeArchive({
        functionBlocks: [{ name: 'FB_OK', inputs: [], outputs: [], inouts: [] }],
        types: [
          manifestStruct('ST_BAD', [
            manifestField('x\r#include', 'INT'),
            manifestField('Y', 'INT'),
            manifestField('EMPTY', ''),
            { name: 'NUMBER', type: 42 },
            'NOT_AN_OBJECT',
            null,
            {
              name: 'HALF',
              type: '__INLINE_ARRAY_INT',
              arrayDimensions: [{ start: 0.5, end: 3 }],
              elementTypeName: 'INT',
            },
            {
              name: 'NO_ELEMENT',
              type: '__INLINE_ARRAY_INT',
              arrayDimensions: [{ start: 0, end: 3 }],
              elementTypeName: '',
            },
          ]),
          manifestStruct('ST_OK', [manifestField('Z', 'BOOL')]),
        ],
      }),
    )

    expect(lib).toEqual(
      expect.objectContaining({
        structs: [
          { name: 'ST_BAD', fields: [{ name: 'Y', type: { definition: 'base-type', value: 'INT' } }] },
          { name: 'ST_OK', fields: [{ name: 'Z', type: { definition: 'base-type', value: 'BOOL' } }] },
        ],
      }),
    )
    expect(lib.pous.map((p) => p.name)).toEqual(['FB_OK'])
  })

  it('reads a non-array fields or members value as empty and still loads every library', () => {
    const broken = makeArchive({
      name: 'broken',
      types: [
        JSON.parse('{"name":"ST_X","kind":"struct","fields":{}}'),
        JSON.parse('{"name":"E_X","kind":"enum","members":7}'),
      ],
    })
    const libs = stlibsToSystemLibraries([broken, makeArchive({ name: 'fine' })])

    expect(libs.map((l) => [l.name, l.structs, l.enums])).toEqual([
      ['broken', [{ name: 'ST_X', fields: [] }], [{ name: 'E_X', members: [] }]],
      ['fine', undefined, undefined],
    ])
  })

  it('drops pointer and reference fields, arrays of them included, and keeps the value fields', () => {
    const lib = stlibToSystemLibrary(
      makeArchive({
        types: [
          manifestStruct('ST_NODE', [
            manifestField('V', 'INT'),
            { name: 'P', type: 'INT', referenceKind: 'ref_to' },
            { name: 'NEXT', type: 'ST_NODE', referenceKind: 'pointer_to' },
            { name: 'RR', type: 'INT', referenceChain: ['ref_to', 'ref_to'] },
            {
              name: 'PA',
              type: '__INLINE_ARRAY_INT',
              arrayDimensions: [{ start: 0, end: 1 }],
              elementTypeName: 'INT',
              elementReferenceChain: ['pointer_to'],
            },
          ]),
        ],
      }),
    )

    expect(lib.structs).toEqual([
      { name: 'ST_NODE', fields: [{ name: 'V', type: { definition: 'base-type', value: 'INT' } }] },
    ])
  })
})

describe('stlibToSystemLibrary — enumerated types', () => {
  it('gives each member its declared value, or the previous value plus one, 0 for the first (AS3, T13)', () => {
    const lib = stlibToSystemLibrary(
      makeArchive({
        types: [
          manifestEnum('E_MODE', [manifestMember('STOP', '1'), manifestMember('RUN', '0')]),
          manifestEnum('E_SPARSE', [
            manifestMember('NEG', '-1'),
            manifestMember('NEXT'),
            manifestMember('HEX', '16#23'),
          ]),
          manifestEnum('E_IMPLICIT', [manifestMember('FIRST'), manifestMember('SECOND')]),
        ],
      }),
    )

    expect(lib).toEqual(
      expect.objectContaining({
        enums: [
          {
            name: 'E_MODE',
            members: [
              { name: 'STOP', value: 1 },
              { name: 'RUN', value: 0 },
            ],
          },
          {
            name: 'E_SPARSE',
            members: [
              { name: 'NEG', value: -1 },
              { name: 'NEXT', value: 0 },
              { name: 'HEX', value: 35 },
            ],
          },
          {
            name: 'E_IMPLICIT',
            members: [
              { name: 'FIRST', value: 0 },
              { name: 'SECOND', value: 1 },
            ],
          },
        ],
      }),
    )
  })

  it('drops a badly named member, keeps the plain integer for an unreadable member and loads the rest (T14)', () => {
    const lib = stlibToSystemLibrary(
      makeArchive({
        functionBlocks: [{ name: 'FB_OK', inputs: [], outputs: [], inouts: [] }],
        types: [
          manifestEnum('E_NAMES', [manifestMember('A'), manifestMember('B\r#x'), manifestMember('C')]),
          manifestEnum('E_TEXT', [manifestMember('ON', '1'), manifestMember('OFF', 'abc')]),
          manifestEnum('E_ENTRY', [manifestMember('X'), 'NOT_AN_OBJECT']),
        ],
      }),
    )

    expect(lib).toEqual(
      expect.objectContaining({
        enums: [
          {
            name: 'E_NAMES',
            members: [
              { name: 'A', value: 0 },
              { name: 'C', value: 2 },
            ],
          },
          { name: 'E_TEXT', members: [] },
          { name: 'E_ENTRY', members: [] },
        ],
      }),
    )
    expect(lib.pous.map((p) => p.name)).toEqual(['FB_OK'])
  })
})

describe('stlibsToSystemLibraries', () => {
  it('maps each archive in the input list', () => {
    const libs = stlibsToSystemLibraries([makeArchive({ name: 'a' }), makeArchive({ name: 'b' })])
    expect(libs.map((l) => l.name)).toEqual(['a', 'b'])
  })

  it('returns an empty list for an empty input', () => {
    expect(stlibsToSystemLibraries([])).toEqual([])
  })
})

describe('stlibsToSystemLibraries — what a PLC build can use', () => {
  /** A mixed library: a widget whose chunk needs the HMI core, and a plain function block and function. */
  const mixed = {
    ...makeArchive({
      name: 'mixed',
      namespace: 'mixed',
      functions: [{ name: 'SCALE', returnType: 'INT', parameters: [] }],
      functionBlocks: [
        { name: 'HMIDIAL', inputs: [], outputs: [], inouts: [] },
        { name: 'COUNTER', inputs: [], outputs: [], inouts: [] },
      ],
    }),
    chunks: [
      { name: 'HMIDIAL', kind: 'functionBlock', deps: [], headers: [{ name: 'hmi_core.h', version: '1' }] },
      { name: 'COUNTER', kind: 'functionBlock', deps: [], headers: [] },
      { name: 'SCALE', kind: 'function', deps: [{ library: 'mixed', name: 'COUNTER' }], headers: [] },
    ],
    dependencies: [],
  }
  mixed.manifest = { ...mixed.manifest, ...{ headers: ['hmi_core.h'] } }

  it('lists only the POUs whose requirements a PLC build meets, and keeps the library', () => {
    const [library] = stlibsToSystemLibraries([mixed])
    expect(library.name).toBe('mixed')
    expect(library.pous.map((p) => p.name).sort()).toEqual(['COUNTER', 'SCALE'])
  })

  it('shows a project only the libraries it uses, without the POUs its PLC build cannot use', () => {
    const plain = makeArchive({ name: 'plain' })
    const archives = [mixed, plain]
    const system = archives.map(stlibToSystemLibrary)
    const libraries = projectPlcLibraries(system, libraryPouRequirements(archives), ['mixed'])
    expect(libraries.map((l) => l.name)).toEqual(['mixed'])
    expect(libraries[0].pous.map((p) => p.name).sort()).toEqual(['COUNTER', 'SCALE'])
  })

  it('keeps every POU of an archive without chunk requirements', () => {
    const [library] = stlibsToSystemLibraries([makeArchive({ name: 'a' })])
    expect(library.pous).toEqual(stlibToSystemLibrary(makeArchive({ name: 'a' })).pous)
  })
})

describe('projectSystemLibraries', () => {
  it('keeps only the libraries the project uses, in installed order', () => {
    const lib = (name: string) => stlibToSystemLibrary(makeArchive({ name }))
    const installed = [lib('bundled'), lib('other'), lib('listed')]

    expect(projectSystemLibraries(installed, ['listed', 'bundled']).map((l) => l.name)).toEqual(['bundled', 'listed'])
  })
})
