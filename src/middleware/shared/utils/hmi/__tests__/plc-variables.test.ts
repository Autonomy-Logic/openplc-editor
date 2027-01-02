import type { PLCVariable } from '../../../ports/types'
import {
  filterHmiVariableTree,
  HMI_GLOBALS_NODE,
  hmiLibraryBlocksOfArchives,
  hmiPlcListing,
  hmiPlcVariables,
  hmiVariablesBelow,
  hmiVariableTree,
} from '../plc-variables'

const v = (name: string, value: string, extra: Partial<PLCVariable> = {}): PLCVariable => ({
  name,
  type: { definition: 'base-type', value },
  location: '',
  documentation: '',
  ...extra,
})

describe('hmiPlcVariables', () => {
  it("lists each program instance's variables, the globals and list members with elementary types", () => {
    const variables = hmiPlcVariables({
      pous: [
        {
          name: 'Main',
          pouType: 'program',
          body: { language: 'st', value: '' },
          interface: {
            variables: [
              v('Level', 'real', { initialValue: ' 12.5 ' }),
              v('Scratch', 'int', { class: 'temp' }),
              v('Motor', 'TON', { type: { definition: 'derived', value: 'TON' } }),
              v('Name', 'string', { class: 'local', initialValue: '' }),
            ],
          },
        },
        {
          name: 'Helper',
          pouType: 'function-block',
          body: { language: 'st', value: '' },
          interface: { variables: [v('X', 'int')] },
        },
      ],
      configurations: {
        resource: {
          tasks: [],
          instances: [
            { name: 'instance0', task: 'task0', program: 'main' },
            { name: 'spare', task: 'task0', program: 'Main' },
            { name: 'ghost', task: 'task0', program: 'Missing' },
          ],
          globalVariables: [v('Alarm', 'bool', { initialValue: 'TRUE' })],
        },
      },
      globalVariableLists: [
        {
          name: 'GVL',
          variables: [v('Output1', 'bool'), v('Axis', 'AXIS', { type: { definition: 'derived', value: 'AXIS' } })],
        },
      ],
    })
    expect(variables).toEqual([
      { path: 'instance0.Main.Level', type: 'REAL', initialValue: '12.5' },
      { path: 'instance0.Main.Name', type: 'STRING' },
      { path: 'spare.Main.Level', type: 'REAL', initialValue: '12.5' },
      { path: 'spare.Main.Name', type: 'STRING' },
      { path: 'Alarm', type: 'BOOL', initialValue: 'TRUE', scope: 'global' },
      { path: 'GVL.Output1', type: 'BOOL' },
    ])
  })

  it('lists a sized string declared as written in the source, below a struct too', () => {
    const sized = { definition: 'user-data-type' as const, value: 'STRING(20)' }
    const variables = hmiPlcVariables({
      pous: [
        {
          name: 'Main',
          pouType: 'program',
          body: { language: 'st', value: '' },
          interface: {
            variables: [
              v('Note', '', { type: sized, initialValue: "'shift A'" }),
              v('Batch', '', { type: { definition: 'user-data-type', value: 'Recipe' } }),
            ],
          },
        },
      ],
      dataTypes: [
        {
          name: 'Recipe',
          derivation: 'structure',
          variable: [{ name: 'Label', type: { definition: 'user-data-type', value: 'wstring[8]' } }],
        },
      ],
      configurations: {
        resource: {
          tasks: [],
          instances: [{ name: 'instance0', task: 'task0', program: 'Main' }],
          globalVariables: [],
        },
      },
    })
    expect(variables).toEqual([
      { path: 'instance0.Main.Note', type: 'STRING(20)', initialValue: "'shift A'" },
      { path: 'instance0.Main.Batch', type: 'Recipe', struct: true },
      { path: 'instance0.Main.Batch.Label', type: 'WSTRING[8]' },
    ])
  })

  it('lists the fields of a structure declared by a library', () => {
    const library = hmiLibraryBlocksOfArchives([
      {
        manifest: {
          functionBlocks: [],
          types: [
            {
              name: 'MOTOR',
              displayName: 'Motor',
              kind: 'struct',
              fields: [
                { name: 'RUNNING', displayName: 'Running', type: 'BOOL' },
                { name: 'SPEED', displayName: 'Speed', type: 'REAL' },
              ],
            },
          ],
        },
      },
    ])
    const variables = hmiPlcVariables(
      {
        pous: [
          {
            name: 'Main',
            pouType: 'program',
            body: { language: 'st', value: '' },
            interface: {
              variables: [
                {
                  name: 'Pump',
                  type: { definition: 'user-data-type', value: 'Motor' },
                  location: '',
                  documentation: '',
                },
              ],
            },
          },
        ],
        configurations: {
          resource: {
            tasks: [],
            instances: [{ name: 'instance0', program: 'Main', task: 'task0' }],
            globalVariables: [],
          },
        },
      },
      library,
    )
    expect(variables).toEqual([
      { path: 'instance0.Main.Pump', type: 'Motor', struct: true },
      { path: 'instance0.Main.Pump.Running', type: 'BOOL' },
      { path: 'instance0.Main.Pump.Speed', type: 'REAL' },
    ])
  })

  it('marks a CONSTANT, so screens read it and never write it', () => {
    const variables = hmiPlcVariables({
      pous: [],
      configurations: {
        resource: {
          tasks: [],
          instances: [],
          globalVariables: [
            v('MaxL', 'int', { class: 'global', flag: 'constant', initialValue: '10' }),
            v('Run', 'bool'),
          ],
        },
      },
    })
    expect(variables).toEqual([
      { path: 'MaxL', type: 'INT', initialValue: '10', constant: true, scope: 'global' },
      { path: 'Run', type: 'BOOL', scope: 'global' },
    ])
  })
})

describe('hmiVariableTree', () => {
  const VARS = [
    { path: 'instance0.Main.Level', type: 'REAL' },
    { path: 'instance0.Main.Run', type: 'BOOL' },
    { path: 'AlarmOn', type: 'BOOL' },
    { path: 'Plant.Pressure', type: 'REAL' },
    { path: 'instance1.Aux.Count', type: 'INT' },
  ]
  const shape = (nodes: ReturnType<typeof hmiVariableTree>): unknown =>
    nodes.map((n) => (n.variable ? n.label : [n.label, shape(n.children)]))

  it('nests the variables by their dotted paths, with the configuration globals under one branch', () => {
    const tree = hmiVariableTree(VARS)
    expect(shape(tree)).toEqual([
      ['instance0', [['Main', ['Level', 'Run']]]],
      ['Globals', ['AlarmOn']],
      ['Plant', ['Pressure']],
      ['instance1', [['Aux', ['Count']]]],
    ])
    expect(tree[1].key).toBe(HMI_GLOBALS_NODE)
    expect(tree[0].children[0].key).toBe('instance0.Main')
    expect(tree[0].children[0].children[0]).toMatchObject({ key: 'instance0.Main.Level', variable: VARS[0] })
  })

  it('nests block pins, struct fields and array elements under their variable', () => {
    const tree = hmiVariableTree([
      { path: 'instance0.Main.T1.Q', type: 'BOOL' },
      { path: 'instance0.Main.Arr[0]', type: 'INT' },
      { path: 'instance0.Main.Ps[1].X', type: 'REAL' },
      { path: 'G.X', type: 'REAL' },
    ])
    expect(shape(tree)).toEqual([
      [
        'instance0',
        [
          [
            'Main',
            [
              ['T1', ['Q']],
              ['Arr', ['[0]']],
              ['Ps', [['[1]', ['X']]]],
            ],
          ],
        ],
      ],
      ['G', ['X']],
    ])
    const ps = tree[0].children[0].children[2]
    expect(ps.key).toBe('instance0.Main.Ps')
    expect(ps.children[0].key).toBe('instance0.Main.Ps[1]')
    expect(ps.children[0].children[0].variable?.path).toBe('instance0.Main.Ps[1].X')
  })

  it('puts configuration globals and what is below them under Globals', () => {
    const tree = hmiVariableTree([
      { path: 'G.Inner.Z', type: 'BOOL', scope: 'global' },
      { path: 'AlarmOn', type: 'BOOL', scope: 'global' },
      { path: 'Plant.Pressure', type: 'REAL' },
    ])
    expect(shape(tree)).toEqual([
      ['Globals', [['G', [['Inner', ['Z']]]], 'AlarmOn']],
      ['Plant', ['Pressure']],
    ])
  })

  it('keeps only the matching variables and the branches leading to them', () => {
    expect(shape(filterHmiVariableTree(hmiVariableTree(VARS), 'lev'))).toEqual([['instance0', [['Main', ['Level']]]]])
    expect(shape(filterHmiVariableTree(hmiVariableTree(VARS), 'alarm'))).toEqual([['Globals', ['AlarmOn']]])
    expect(filterHmiVariableTree(hmiVariableTree(VARS), 'nothing')).toEqual([])
  })
})

describe('hmiVariablesBelow', () => {
  it("lists a widget's variables: elementary ones as they are, structures whole with their fields", () => {
    const library = hmiLibraryBlocksOfArchives([
      {
        manifest: {
          functionBlocks: [],
          types: [
            {
              name: 'POINT',
              displayName: 'Point',
              kind: 'struct',
              fields: [{ name: 'X', displayName: 'X', type: 'REAL' }],
            },
            {
              name: 'MOTOR',
              displayName: 'Motor',
              kind: 'struct',
              fields: [
                { name: 'RUNNING', displayName: 'Running', type: 'BOOL' },
                { name: 'AT', displayName: 'At', type: 'Point' },
              ],
            },
            { name: 'MODE', displayName: 'Mode', kind: 'enum' },
            { kind: 'struct' },
          ],
        },
      },
    ])
    const variables = hmiVariablesBelow(
      [
        { path: 'Running', type: 'bool' },
        { path: 'Pump', type: 'Motor' },
        { path: 'Tank', type: 'TankData' },
        { path: 'Other', type: 'Unknown' },
      ],
      {
        dataTypes: [
          {
            name: 'TankData',
            derivation: 'structure',
            variable: [{ name: 'Level', type: { definition: 'base-type', value: 'real' } }],
          },
        ],
      },
      library,
    )
    expect(variables).toEqual([
      { path: 'Running', type: 'BOOL' },
      { path: 'Pump', type: 'Motor', struct: true },
      { path: 'Pump.Running', type: 'BOOL' },
      { path: 'Pump.At', type: 'Point', struct: true },
      { path: 'Pump.At.X', type: 'REAL' },
      { path: 'Tank', type: 'TankData', struct: true },
      { path: 'Tank.Level', type: 'REAL' },
      { path: 'Other', type: 'Unknown' },
    ])
    expect(hmiVariablesBelow([{ path: 'Pump', type: 'Motor' }], {})).toEqual([{ path: 'Pump', type: 'Motor' }])
  })
})

describe('hmiPlcListing', () => {
  it('tells what it lists only in part or not at all, with the bounds of an array that has literal ones', () => {
    const array = (name: string, dimension: string): PLCVariable => ({
      ...v(name, 'real'),
      type: {
        definition: 'array',
        value: `ARRAY[${dimension}] OF REAL`,
        data: { baseType: { definition: 'base-type', value: 'real' }, dimensions: [{ dimension }] },
      },
    })
    const { variables, cuts } = hmiPlcListing({
      pous: [
        {
          name: 'Main',
          pouType: 'program',
          body: { language: 'st', value: '' },
          interface: {
            variables: [
              array('Short', '0..31'),
              array('Long', '0..99'),
              array('Open', '0..N'),
              { ...v('Mode', 'int'), type: { definition: 'user-data-type', value: 'Modes' } },
            ],
          },
        },
      ],
      configurations: {
        resource: {
          tasks: [],
          instances: [{ name: 'instance0', task: 'task0', program: 'Main' }],
          globalVariables: [],
        },
      },
    })
    expect(variables.filter((x) => !x.source)).toHaveLength(64)
    expect(cuts).toEqual([
      { path: 'instance0.Main.Long', ranges: [[0, 99]] },
      { path: 'instance0.Main.Open' },
      { path: 'instance0.Main.Mode' },
    ])
  })

  it('lists the elements of an array field of a library structure', () => {
    const blocks = hmiLibraryBlocksOfArchives([
      {
        manifest: {
          functionBlocks: [],
          types: [
            {
              name: 'MOTOR',
              kind: 'struct',
              fields: [
                { name: 'X', type: 'REAL' },
                {
                  name: 'BUF',
                  type: '__INLINE_ARRAY_REAL',
                  arrayDimensions: [{ start: 0, end: 1 }],
                  elementTypeName: 'REAL',
                },
              ],
            },
          ],
        },
      },
    ])
    expect(hmiVariablesBelow([{ path: 'M', type: 'Motor' }], {}, blocks).map((x) => x.path)).toEqual([
      'M',
      'M.X',
      'M.BUF[0]',
      'M.BUF[1]',
    ])
  })
})
