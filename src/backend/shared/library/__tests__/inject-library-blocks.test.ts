import type { StlibArchiveDTO } from '../../../../middleware/shared/ports/library-port'
import type { PLCProjectData } from '../../../../middleware/shared/ports/types'
import {
  findLibrariesMissingNativeSources,
  findLibraryBlockNameClashes,
  graftLibraryBlocks,
  injectLibraryBlocks,
} from '../inject-library-blocks'

// -- helpers ------------------------------------------------------------------

/** A whole authored native POU file: ST header + native body. */
const cppFile = (name: string, body = 'void setup() {}\nvoid loop() { SCALED = RAW * GAIN; }') => `(* Scales *)
FUNCTION_BLOCK ${name}
VAR_INPUT
  RAW : INT;
  GAIN : INT;
END_VAR
VAR_OUTPUT
  SCALED : INT;
END_VAR
${body}
END_FUNCTION_BLOCK
`

const pyFile = (name: string) => `FUNCTION_BLOCK ${name}
VAR_INPUT
  IN_VAL : INT;
END_VAR
VAR_OUTPUT
  OUT_VAL : INT;
END_VAR
def block_loop():
    global OUT_VAL
    OUT_VAL = IN_VAL + 1
END_FUNCTION_BLOCK
`

function project(overrides: { libraries?: Array<{ name: string; version: string }>; pous?: string[] }): PLCProjectData {
  return {
    pous: (overrides.pous ?? []).map((name) => ({
      name,
      pouType: 'program',
      interface: { variables: [] },
      body: { language: 'st', value: 'x := 1;' },
    })),
    ...(overrides.libraries ? { libraries: overrides.libraries } : {}),
  } as unknown as PLCProjectData
}

/** An archive shaped the way strucpp now emits one. */
function archive(
  name: string,
  blocks: Array<{ name: string; language: 'cpp' | 'python'; file?: string; source?: string | null }> = [],
  opts: { stBlocks?: string[] } = {},
): StlibArchiveDTO {
  const sources: Array<{ fileName: string; source: string }> = []
  const functionBlocks: unknown[] = (opts.stBlocks ?? []).map((n) => ({
    name: n,
    inputs: [],
    outputs: [],
    inouts: [],
  }))

  for (const block of blocks) {
    const fileName = block.file ?? `${block.name}.${block.language === 'cpp' ? 'cpp' : 'py'}`
    const source =
      block.source === undefined ? (block.language === 'cpp' ? cppFile(block.name) : pyFile(block.name)) : block.source
    functionBlocks.push({
      name: block.name,
      inputs: [],
      outputs: [],
      inouts: [],
      implementation: block.language,
      sourceFile: fileName,
    })
    if (source !== null) sources.push({ fileName, source })
  }

  return { manifest: { name, version: '1.0.0', functionBlocks }, sources } as unknown as StlibArchiveDTO
}

// -- tests --------------------------------------------------------------------

describe('injectLibraryBlocks', () => {
  it('returns the same object when the project enables no libraries', () => {
    const data = project({ pous: ['main'] })
    expect(injectLibraryBlocks(data, [archive('lib', [{ name: 'X', language: 'cpp' }])])).toBe(data)
  })

  it('returns the same object when the library list is empty', () => {
    const data = project({ pous: ['main'], libraries: [] })
    expect(injectLibraryBlocks(data, [archive('lib', [{ name: 'X', language: 'cpp' }])])).toBe(data)
  })

  it('returns the same object for a library of only ST blocks', () => {
    const data = project({ libraries: [{ name: 'lib', version: '1.0.0' }] })
    expect(injectLibraryBlocks(data, [archive('lib', [], { stBlocks: ['ST_ADD'] })])).toBe(data)
  })

  it("skips a block whose name the project's own POUs already use", () => {
    // Same precedence the variables parser and the pin resolver apply: a POU
    // the user wrote wins over a library block of the same name, and the
    // library block is left out rather than shadowing it.
    const data = project({ pous: ['main', 'TCP_CLIENT'], libraries: [{ name: 'network_tools', version: '1.0.0' }] })
    const result = injectLibraryBlocks(data, [archive('network_tools', [{ name: 'TCP_CLIENT', language: 'cpp' }])])

    expect(result).toBe(data)
    expect(result.pous.map((p) => p.name)).toEqual(['main', 'TCP_CLIENT'])
  })

  it('grafts only the first of two libraries shipping the same block name', () => {
    const data = project({
      pous: ['main'],
      libraries: [
        { name: 'libA', version: '1.0.0' },
        { name: 'libB', version: '1.0.0' },
      ],
    })
    const result = injectLibraryBlocks(data, [
      archive('libA', [{ name: 'DUP', language: 'cpp' }]),
      archive('libB', [{ name: 'DUP', language: 'cpp' }]),
    ])

    expect(result.pous.map((p) => p.name)).toEqual(['main', 'DUP'])
  })

  it('grafts a C++ block, parsing its interface and body from the authored file', () => {
    const data = project({ pous: ['main'], libraries: [{ name: 'network_tools', version: '1.0.0' }] })
    const result = injectLibraryBlocks(data, [archive('network_tools', [{ name: 'TCP_CLIENT', language: 'cpp' }])])

    expect(result).not.toBe(data)
    expect(result.pous.map((p) => p.name)).toEqual(['main', 'TCP_CLIENT'])

    const grafted = result.pous[1]
    expect(grafted.pouType).toBe('function-block')
    expect(grafted.body.language).toBe('cpp')
    // Interface recovered from the ST header, not from serialized metadata.
    expect(grafted.interface?.variables.map((v) => `${v.name}:${v.class}`)).toEqual([
      'RAW:input',
      'GAIN:input',
      'SCALED:output',
    ])
    // Body is the native code only — the ST header is stripped, exactly as it
    // is for a POU read off disk.
    expect(grafted.body.value).toContain('void loop()')
    expect(grafted.body.value).not.toContain('VAR_INPUT')
    expect(grafted.documentation).toBe('Scales')
  })

  it('grafts a Python block as a python POU', () => {
    const data = project({ libraries: [{ name: 'pylib', version: '1.0.0' }] })
    const result = injectLibraryBlocks(data, [archive('pylib', [{ name: 'SCALE', language: 'python' }])])

    expect(result.pous).toHaveLength(1)
    expect(result.pous[0].name).toBe('SCALE')
    expect(result.pous[0].body.language).toBe('python')
    expect(result.pous[0].body.value).toContain('def block_loop()')
  })

  it('grafts C++ and Python blocks from one archive, leaving ST blocks alone', () => {
    const data = project({ libraries: [{ name: 'mixed', version: '1.0.0' }] })
    const result = injectLibraryBlocks(data, [
      archive(
        'mixed',
        [
          { name: 'C', language: 'cpp' },
          { name: 'P', language: 'python' },
        ],
        { stBlocks: ['S'] },
      ),
    ])

    expect(result.pous.map((p) => `${p.name}:${p.body.language}`)).toEqual(['C:cpp', 'P:python'])
  })

  it('ignores archives the project has not enabled', () => {
    const data = project({ libraries: [{ name: 'enabled', version: '1.0.0' }] })
    const result = injectLibraryBlocks(data, [
      archive('enabled', [{ name: 'Yes', language: 'cpp' }]),
      archive('disabled', [{ name: 'No', language: 'cpp' }]),
    ])

    expect(result.pous.map((p) => p.name)).toEqual(['Yes'])
  })

  it('ignores an archive with no manifest name', () => {
    const data = project({ libraries: [{ name: 'lib', version: '1.0.0' }] })
    const broken = { sources: [] } as unknown as StlibArchiveDTO
    expect(injectLibraryBlocks(data, [broken])).toBe(data)
  })

  it('resolves the source by sourceFile, not by guessing from the block name', () => {
    const data = project({ libraries: [{ name: 'lib', version: '1.0.0' }] })
    const result = injectLibraryBlocks(data, [
      archive('lib', [{ name: 'Block', language: 'cpp', file: 'differently_named.cpp' }]),
    ])
    expect(result.pous.map((p) => p.name)).toEqual(['Block'])
  })

  it('skips a native block whose manifest entry names no source file', () => {
    const data = project({ libraries: [{ name: 'lib', version: '1.0.0' }] })
    const noSourceFile = {
      manifest: {
        name: 'lib',
        version: '1.0.0',
        functionBlocks: [{ name: 'X', inputs: [], outputs: [], inouts: [], implementation: 'cpp' }],
      },
    } as unknown as StlibArchiveDTO
    expect(injectLibraryBlocks(data, [noSourceFile]).pous).toEqual([])
  })

  it('tolerates an archive with no manifest.functionBlocks array', () => {
    const data = project({ pous: ['main'], libraries: [{ name: 'lib', version: '1.0.0' }] })
    const bare = { manifest: { name: 'lib', version: '1.0.0' } } as unknown as StlibArchiveDTO
    expect(injectLibraryBlocks(data, [bare])).toBe(data)
  })

  it('skips a block whose source is missing from the archive', () => {
    const data = project({ libraries: [{ name: 'lib', version: '1.0.0' }] })
    const result = injectLibraryBlocks(data, [archive('lib', [{ name: 'Gone', language: 'cpp', source: null }])])
    expect(result.pous).toEqual([])
  })

  it('skips a block whose header the parser rejects, without aborting the graft', () => {
    const data = project({ libraries: [{ name: 'lib', version: '1.0.0' }] })
    const result = injectLibraryBlocks(data, [
      archive('lib', [
        { name: 'Bad', language: 'cpp', source: 'this is not a POU at all' },
        { name: 'Good', language: 'cpp' },
      ]),
    ])
    expect(result.pous.map((p) => p.name)).toEqual(['Good'])
  })

  it('returns the project untouched when every native block fails to parse', () => {
    const data = project({ pous: ['main'], libraries: [{ name: 'lib', version: '1.0.0' }] })
    const result = injectLibraryBlocks(data, [archive('lib', [{ name: 'Bad', language: 'cpp', source: 'not a POU' }])])
    expect(result).toBe(data)
  })

  it('does not mutate the input project', () => {
    const data = project({ pous: ['main'], libraries: [{ name: 'lib', version: '1.0.0' }] })
    injectLibraryBlocks(data, [archive('lib', [{ name: 'X', language: 'cpp' }])])
    expect(data.pous).toHaveLength(1)
  })
})

describe('findLibrariesMissingNativeSources', () => {
  it('returns nothing when the project enables no libraries', () => {
    expect(
      findLibrariesMissingNativeSources(project({}), [archive('lib', [{ name: 'X', language: 'cpp', source: null }])]),
    ).toEqual([])
  })

  it('returns nothing when every native block carries source', () => {
    const data = project({ libraries: [{ name: 'lib', version: '1.0.0' }] })
    const archives = [
      archive('lib', [
        { name: 'X', language: 'cpp' },
        { name: 'Y', language: 'python' },
      ]),
    ]
    expect(findLibrariesMissingNativeSources(data, archives)).toEqual([])
  })

  it('returns nothing for a library of only ST blocks', () => {
    const data = project({ libraries: [{ name: 'lib', version: '1.0.0' }] })
    expect(findLibrariesMissingNativeSources(data, [archive('lib', [], { stBlocks: ['S'] })])).toEqual([])
  })

  it.each([
    ['absent from sources', null],
    ['present but empty', ''],
    ['whitespace only', '   \n '],
  ])('flags a library whose native source is %s', (_label, source) => {
    const data = project({ libraries: [{ name: 'lib', version: '1.0.0' }] })
    expect(findLibrariesMissingNativeSources(data, [archive('lib', [{ name: 'X', language: 'cpp', source }])])).toEqual(
      ['lib'],
    )
  })

  it('reports each library once even with several sourceless blocks', () => {
    const data = project({ libraries: [{ name: 'lib', version: '1.0.0' }] })
    const archives = [
      archive('lib', [
        { name: 'A', language: 'cpp', source: null },
        { name: 'B', language: 'python', source: null },
      ]),
    ]
    expect(findLibrariesMissingNativeSources(data, archives)).toEqual(['lib'])
  })

  it('ignores sourceless blocks in libraries the project has not enabled', () => {
    const data = project({ libraries: [{ name: 'enabled', version: '1.0.0' }] })
    const archives = [
      archive('enabled', [{ name: 'Good', language: 'cpp' }]),
      archive('disabled', [{ name: 'Bad', language: 'cpp', source: null }]),
    ]
    expect(findLibrariesMissingNativeSources(data, archives)).toEqual([])
  })
})

describe('findLibraryBlockNameClashes', () => {
  const libs = [{ name: 'network_tools', version: '1.0.0' }]

  it('names a project POU that has the name of a C++ or Python block, with its kind and the library', () => {
    const data = project({ pous: ['main', 'tcp_client', 'PY_BLOCK'], libraries: libs })
    const archives = [
      archive('network_tools', [
        { name: 'TCP_CLIENT', language: 'cpp' },
        { name: 'PY_BLOCK', language: 'python' },
      ]),
    ]
    expect(findLibraryBlockNameClashes(data, archives)).toEqual([
      "PROGRAM 'tcp_client' has the name of a function block of library 'network_tools'; rename it.",
      "PROGRAM 'PY_BLOCK' has the name of a function block of library 'network_tools'; rename it.",
    ])
  })

  it('reports nothing for a library the project has not enabled, or for its ST blocks', () => {
    const data = project({ pous: ['TCP_CLIENT', 'ST_ADD'], libraries: libs })
    const archives = [
      archive('network_tools', [], { stBlocks: ['ST_ADD'] }),
      archive('other', [{ name: 'TCP_CLIENT', language: 'cpp' }]),
    ]
    expect(findLibraryBlockNameClashes(data, archives)).toEqual([])
  })

  it('names only the first enabled library shipping the name', () => {
    const data = project({
      pous: ['DUP'],
      libraries: [
        { name: 'libA', version: '1.0.0' },
        { name: 'libB', version: '1.0.0' },
      ],
    })
    const archives = [
      archive('libA', [{ name: 'DUP', language: 'cpp' }]),
      archive('libB', [{ name: 'DUP', language: 'cpp' }]),
    ]
    expect(findLibraryBlockNameClashes(data, archives)).toEqual([
      "PROGRAM 'DUP' has the name of a function block of library 'libA'; rename it.",
    ])
  })

  it('never reports a block injectLibraryBlocks grafted', () => {
    const archives = [archive('network_tools', [{ name: 'TCP_CLIENT', language: 'cpp' }])]
    const grafted = injectLibraryBlocks(project({ pous: ['main'], libraries: libs }), archives)
    expect(grafted.pous.map((p) => p.name)).toEqual(['main', 'TCP_CLIENT'])
    expect(findLibraryBlockNameClashes(grafted, archives)).toEqual([])
  })
})

describe('graftLibraryBlocks', () => {
  const libs = [{ name: 'network_tools', version: '1.0.0' }]

  it('grafts the native blocks when nothing is wrong', () => {
    const result = graftLibraryBlocks(project({ pous: ['main'], libraries: libs }), [
      archive('network_tools', [{ name: 'TCP_CLIENT', language: 'cpp' }]),
    ])
    expect('error' in result ? result.error : result.projectData.pous.map((p) => p.name)).toEqual([
      'main',
      'TCP_CLIENT',
    ])
  })

  it('fails naming a library that ships a native block without its source, before any clash', () => {
    const result = graftLibraryBlocks(project({ pous: ['TCP_CLIENT'], libraries: libs }), [
      archive('network_tools', [{ name: 'TCP_CLIENT', language: 'cpp', source: null }]),
    ])
    expect(result).toEqual({
      error:
        'These libraries ship C/C++ or Python blocks without their source, so they cannot be built: network_tools. ' +
        'Reinstall them from a build that includes sources.',
    })
  })

  it('fails with one line per project POU named like a native block', () => {
    const result = graftLibraryBlocks(project({ pous: ['main', 'TCP_CLIENT', 'PY_BLOCK'], libraries: libs }), [
      archive('network_tools', [
        { name: 'TCP_CLIENT', language: 'cpp' },
        { name: 'PY_BLOCK', language: 'python' },
      ]),
    ])
    expect(result).toEqual({
      error:
        "PROGRAM 'TCP_CLIENT' has the name of a function block of library 'network_tools'; rename it.\n" +
        "PROGRAM 'PY_BLOCK' has the name of a function block of library 'network_tools'; rename it.",
    })
  })
})
