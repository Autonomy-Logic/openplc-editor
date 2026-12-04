import type { SystemLibrary } from '../../../middleware/shared/ports/library-types'
import type { PLCDataType, PLCPou, PLCVariable } from '../../../middleware/shared/ports/types'
import { createTestStore } from '../../store/testing'
import type { DebugVariableEntry } from '../debug-parser'
import type { DebugNodeVisitor, TraversalContext } from '../debug-tree-traversal'
import { lookupEnumValues, resolveLeafType, traverseNestedType, traverseVariable } from '../debug-tree-traversal'
import { E_MODE_MEMBERS, ENUM_LIBRARY } from './fixtures/library-enums'
import { STRUCT_LIBRARY, WRAPPER_STRUCT } from './fixtures/library-structs'

/** System libraries pre-loaded into the store by `jest-vi-shim.ts`. */
const SYSTEM_LIBS = createTestStore().getState().libraries.system

/** `lookupEnumValues` with the signature the library-aware lookup declares. */
const lookupEnum: (projectType: string, dataTypes: PLCDataType[], systemLibraries: SystemLibrary[]) => unknown =
  lookupEnumValues

// ---------------------------------------------------------------------------
// Simple visitor that collects node info into a plain object
// ---------------------------------------------------------------------------

interface SimpleNode {
  kind: 'leaf' | 'complex' | 'array'
  name: string
  fullPath: string
  compositeKey: string
  typeName: string
  debugIndex?: number
  arrayIndices?: [number, number]
  children?: SimpleNode[]
}

const simpleVisitor: DebugNodeVisitor<SimpleNode> = {
  visitLeaf(name, fullPath, compositeKey, typeName, debugIndex) {
    return { kind: 'leaf', name, fullPath, compositeKey, typeName, debugIndex }
  },
  visitComplex(name, fullPath, compositeKey, typeName, children) {
    return { kind: 'complex', name, fullPath, compositeKey, typeName, children }
  },
  visitArray(name, fullPath, compositeKey, elementTypeName, arrayIndices, children) {
    return { kind: 'array', name, fullPath, compositeKey, typeName: elementTypeName, arrayIndices, children }
  },
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeBaseVariable(name: string, baseType: string, cls: PLCVariable['class'] = 'local'): PLCVariable {
  return {
    name,
    class: cls,
    type: { definition: 'base-type', value: baseType },
    location: '',
    documentation: '',
  }
}

function makeDerivedVariable(name: string, typeName: string, cls: PLCVariable['class'] = 'local'): PLCVariable {
  return {
    name,
    class: cls,
    type: { definition: 'derived', value: typeName },
    location: '',
    documentation: '',
  }
}

function makeArrayVariable(
  name: string,
  baseTypeDef: 'base-type' | 'user-data-type',
  baseTypeValue: string,
  dimension: string,
  cls: PLCVariable['class'] = 'local',
): PLCVariable {
  return {
    name,
    class: cls,
    type: {
      definition: 'array',
      value: `ARRAY [${dimension}] OF ${baseTypeValue}`,
      data: {
        baseType: { definition: baseTypeDef, value: baseTypeValue },
        dimensions: [{ dimension }],
      },
    },
    location: '',
    documentation: '',
  }
}

function makeUdtVariable(name: string, typeName: string, cls: PLCVariable['class'] = 'local'): PLCVariable {
  return {
    name,
    class: cls,
    type: { definition: 'user-data-type', value: typeName },
    location: '',
    documentation: '',
  }
}

function makeDebugVar(name: string, type: string, index: number): DebugVariableEntry {
  return { name, type, index }
}

function makePou(name: string, pouType: PLCPou['pouType'], vars: PLCVariable[] = []): PLCPou {
  return {
    name,
    pouType,
    interface: { variables: vars },
    body: { language: 'st', value: '' },
  }
}

function makeStructDataType(name: string, fields: { name: string; type: PLCVariable['type'] }[]): PLCDataType {
  return {
    name,
    derivation: 'structure',
    variable: fields.map((f) => ({ name: f.name, type: f.type })),
  }
}

function makeContext(overrides: Partial<TraversalContext> = {}): TraversalContext {
  return {
    debugVariables: [],
    projectPous: [],
    dataTypes: [],
    systemLibraries: SYSTEM_LIBS,
    instanceName: 'INSTANCE0',
    pouName: 'Main',
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('traverseVariable', () => {
  describe('base-type variables', () => {
    it('returns a leaf node for a base-type variable', () => {
      const variable = makeBaseVariable('SPEED', 'INT')
      const debugVars = [makeDebugVar('INSTANCE0.SPEED', 'INT_ENUM', 0)]
      const ctx = makeContext({ debugVariables: debugVars })

      const result = traverseVariable(variable, ctx, simpleVisitor)

      expect(result.kind).toBe('leaf')
      expect(result.name).toBe('SPEED')
      expect(result.fullPath).toBe('INSTANCE0.SPEED')
      expect(result.compositeKey).toBe('Main:SPEED')
      expect(result.typeName).toBe('INT')
      expect(result.debugIndex).toBe(0)
    })

    it('returns undefined debugIndex when variable not found in debug.c', () => {
      const variable = makeBaseVariable('MISSING', 'BOOL')
      const ctx = makeContext()

      const result = traverseVariable(variable, ctx, simpleVisitor)

      expect(result.debugIndex).toBeUndefined()
    })
  })

  describe('external variables', () => {
    it('resolves external base-type variables to the global path + canonical key', () => {
      const variable = makeBaseVariable('GLOBAL_FLAG', 'BOOL', 'external')
      const debugVars = [makeDebugVar('GLOBAL_FLAG', 'BOOL_ENUM', 5)]
      const ctx = makeContext({ debugVariables: debugVars })

      const result = traverseVariable(variable, ctx, simpleVisitor)

      expect(result.fullPath).toBe('GLOBAL_FLAG')
      expect(result.debugIndex).toBe(5)
      // POU-independent key so every reference dedups to one watch.
      expect(result.compositeKey).toBe('Config0:GLOBAL_FLAG')
    })

    it('surfaces a function block VAR_EXTERNAL as a canonical global child', () => {
      // A user FB that references a global via VAR_EXTERNAL. The global lives at
      // its bare name; the FB member must resolve there (not to an instance
      // path) so it shows the shared value and dedups across every reference.
      const customFb = makePou('MyFb', 'function-block', [
        makeBaseVariable('LOCAL_X', 'INT', 'local'),
        makeBaseVariable('SHARED', 'INT', 'external'),
      ])
      const variable = makeDerivedVariable('inst', 'MyFb')
      const debugVars = [makeDebugVar('INSTANCE0.INST.LOCAL_X', 'INT_ENUM', 3), makeDebugVar('SHARED', 'INT_ENUM', 42)]
      const ctx = makeContext({ debugVariables: debugVars, projectPous: [customFb] })

      const result = traverseVariable(variable, ctx, simpleVisitor)

      const shared = result.children!.find((c) => c.name === 'SHARED')
      expect(shared).toBeDefined()
      expect(shared!.fullPath).toBe('SHARED')
      expect(shared!.compositeKey).toBe('Config0:SHARED')
      expect(shared!.debugIndex).toBe(42)
      // Local member keeps its instance-scoped path.
      const local = result.children!.find((c) => c.name === 'LOCAL_X')
      expect(local!.compositeKey).toBe('Main:inst.LOCAL_X')
    })
  })

  describe('derived-type (function block) variables', () => {
    it('expands a standard library FB (SR) into complex node', () => {
      const variable = makeDerivedVariable('mySR', 'SR')
      const debugVars = [
        makeDebugVar('INSTANCE0.MYSR.S1', 'BOOL_ENUM', 0),
        makeDebugVar('INSTANCE0.MYSR.R', 'BOOL_ENUM', 1),
        makeDebugVar('INSTANCE0.MYSR.Q1', 'BOOL_ENUM', 2),
      ]
      const ctx = makeContext({ debugVariables: debugVars })

      const result = traverseVariable(variable, ctx, simpleVisitor)

      expect(result.kind).toBe('complex')
      expect(result.children).toHaveLength(3)
      expect(result.children![0].name).toBe('S1')
      expect(result.children![0].debugIndex).toBe(0)
    })

    it('expands a custom FB into complex node', () => {
      const customFb = makePou('MyCustomFB', 'function-block', [
        makeBaseVariable('X', 'INT', 'input'),
        makeBaseVariable('Y', 'BOOL', 'output'),
      ])
      const variable = makeDerivedVariable('inst', 'MyCustomFB')
      const debugVars = [
        makeDebugVar('INSTANCE0.INST.X', 'INT_ENUM', 10),
        makeDebugVar('INSTANCE0.INST.Y', 'BOOL_ENUM', 11),
      ]
      const ctx = makeContext({ debugVariables: debugVars, projectPous: [customFb] })

      const result = traverseVariable(variable, ctx, simpleVisitor)

      expect(result.kind).toBe('complex')
      expect(result.children).toHaveLength(2)
    })

    it('treats unresolvable derived type as leaf', () => {
      const variable = makeDerivedVariable('inst', 'NonExistent')
      const debugVars = [makeDebugVar('INSTANCE0.INST', 'INT_ENUM', 99)]
      const ctx = makeContext({ debugVariables: debugVars })

      const result = traverseVariable(variable, ctx, simpleVisitor)

      expect(result.kind).toBe('leaf')
      expect(result.debugIndex).toBe(99)
    })

    it('handles nested FB with derived-type child', () => {
      const innerFb = makePou('InnerFB', 'function-block', [makeBaseVariable('Q', 'BOOL', 'output')])
      const outerFb = makePou('OuterFB', 'function-block', [makeDerivedVariable('inner', 'InnerFB', 'local')])
      const variable = makeDerivedVariable('outer', 'OuterFB')
      const debugVars = [makeDebugVar('INSTANCE0.OUTER.INNER.Q', 'BOOL_ENUM', 20)]
      const ctx = makeContext({ debugVariables: debugVars, projectPous: [innerFb, outerFb] })

      const result = traverseVariable(variable, ctx, simpleVisitor)

      expect(result.kind).toBe('complex')
      expect(result.children![0].kind).toBe('complex')
      expect(result.children![0].children![0].name).toBe('Q')
      expect(result.children![0].children![0].debugIndex).toBe(20)
    })

    it('handles FB with user-data-type child that is an FB', () => {
      const innerFb = makePou('SubFB', 'function-block', [makeBaseVariable('Z', 'INT', 'output')])
      const outerFb = makePou('WrapperFB', 'function-block', [makeUdtVariable('sub', 'SubFB', 'local')])
      const variable = makeDerivedVariable('wrapper', 'WrapperFB')
      const debugVars = [makeDebugVar('INSTANCE0.WRAPPER.SUB.Z', 'INT_ENUM', 30)]
      const ctx = makeContext({ debugVariables: debugVars, projectPous: [innerFb, outerFb] })

      const result = traverseVariable(variable, ctx, simpleVisitor)

      expect(result.kind).toBe('complex')
      expect(result.children![0].kind).toBe('complex')
    })

    it('handles FB with user-data-type child that is a struct', () => {
      const structType = makeStructDataType('MyStruct', [
        { name: 'field1', type: { definition: 'base-type', value: 'INT' } },
      ])
      const outerFb = makePou('FBWithStruct', 'function-block', [makeUdtVariable('data', 'MyStruct', 'local')])
      const variable = makeDerivedVariable('inst', 'FBWithStruct')
      const debugVars = [makeDebugVar('INSTANCE0.INST.DATAFIELD1', 'INT_ENUM', 40)]
      const ctx = makeContext({ debugVariables: debugVars, projectPous: [outerFb], dataTypes: [structType] })

      const result = traverseVariable(variable, ctx, simpleVisitor)

      expect(result.kind).toBe('complex')
      expect(result.children![0].kind).toBe('complex')
      expect(result.children![0].children![0].name).toBe('field1')
    })

    it('handles FB with array child', () => {
      const outerFb = makePou('FBWithArray', 'function-block', [
        makeArrayVariable('arr', 'base-type', 'INT', '0..1', 'local'),
      ])
      const variable = makeDerivedVariable('inst', 'FBWithArray')
      const debugVars = [
        makeDebugVar('INSTANCE0.INST.ARR[0]', 'INT_ENUM', 50),
        makeDebugVar('INSTANCE0.INST.ARR[1]', 'INT_ENUM', 51),
      ]
      const ctx = makeContext({ debugVariables: debugVars, projectPous: [outerFb] })

      const result = traverseVariable(variable, ctx, simpleVisitor)

      expect(result.kind).toBe('complex')
      expect(result.children![0].kind).toBe('array')
      expect(result.children![0].children).toHaveLength(2)
    })

    it('skips FB child with array definition but no data', () => {
      const outerFb = makePou('FBWithBadArray', 'function-block', [
        {
          name: 'badArr',
          class: 'local' as PLCVariable['class'],
          type: { definition: 'array' as const, value: 'ARRAY' },
          location: '',
          documentation: '',
        },
      ])
      const variable = makeDerivedVariable('inst', 'FBWithBadArray')
      const ctx = makeContext({ projectPous: [outerFb] })

      const result = traverseVariable(variable, ctx, simpleVisitor)

      // badArr has array definition but no data, so it is skipped by the FB child loop
      expect(result.kind).toBe('complex')
      expect(result.children).toHaveLength(0)
    })
  })

  describe('user-data-type variables', () => {
    it('expands a structure into a complex node', () => {
      const structType = makeStructDataType('Point', [
        { name: 'x', type: { definition: 'base-type', value: 'INT' } },
        { name: 'y', type: { definition: 'base-type', value: 'INT' } },
      ])
      const variable = makeUdtVariable('pos', 'Point')
      const debugVars = [makeDebugVar('INSTANCE0.POSX', 'INT_ENUM', 10), makeDebugVar('INSTANCE0.POSY', 'INT_ENUM', 11)]
      const ctx = makeContext({ debugVariables: debugVars, dataTypes: [structType] })

      const result = traverseVariable(variable, ctx, simpleVisitor)

      expect(result.kind).toBe('complex')
      expect(result.children).toHaveLength(2)
      expect(result.children![0].name).toBe('x')
      expect(result.children![0].fullPath).toContain('X')
    })

    it('treats unresolvable UDT as leaf', () => {
      const variable = makeUdtVariable('unknown', 'NoSuchType')
      const debugVars = [makeDebugVar('INSTANCE0.UNKNOWN', 'INT_ENUM', 99)]
      const ctx = makeContext({ debugVariables: debugVars })

      const result = traverseVariable(variable, ctx, simpleVisitor)

      expect(result.kind).toBe('leaf')
    })

    it('resolves UDT to FB when name matches a function-block POU', () => {
      const customFb = makePou('SomeFB', 'function-block', [makeBaseVariable('Q', 'BOOL', 'output')])
      const variable = makeUdtVariable('inst', 'SomeFB')
      const debugVars = [makeDebugVar('INSTANCE0.INST.Q', 'BOOL_ENUM', 55)]
      const ctx = makeContext({ debugVariables: debugVars, projectPous: [customFb] })

      const result = traverseVariable(variable, ctx, simpleVisitor)

      expect(result.kind).toBe('complex')
      expect(result.children![0].name).toBe('Q')
    })

    it('handles struct with nested UDT field that is a struct', () => {
      const innerStruct = makeStructDataType('Inner', [
        { name: 'val', type: { definition: 'base-type', value: 'INT' } },
      ])
      const outerStruct = makeStructDataType('Outer', [
        { name: 'nested', type: { definition: 'user-data-type', value: 'Inner' } },
      ])
      const variable = makeUdtVariable('obj', 'Outer')
      const debugVars = [makeDebugVar('INSTANCE0.OBJNESTEDVAL', 'INT_ENUM', 70)]
      const ctx = makeContext({ debugVariables: debugVars, dataTypes: [innerStruct, outerStruct] })

      const result = traverseVariable(variable, ctx, simpleVisitor)

      expect(result.kind).toBe('complex')
      expect(result.children![0].kind).toBe('complex')
      expect(result.children![0].children![0].name).toBe('val')
    })

    it('handles struct with nested UDT field that is an FB', () => {
      const fbPou = makePou('NestedFB', 'function-block', [makeBaseVariable('OUT', 'BOOL', 'output')])
      const outerStruct = makeStructDataType('StructWithFB', [
        { name: 'fb', type: { definition: 'user-data-type', value: 'NestedFB' } },
      ])
      const variable = makeUdtVariable('data', 'StructWithFB')
      const debugVars = [makeDebugVar('INSTANCE0.DATAFB.OUT', 'BOOL_ENUM', 80)]
      const ctx = makeContext({ debugVariables: debugVars, projectPous: [fbPou], dataTypes: [outerStruct] })

      const result = traverseVariable(variable, ctx, simpleVisitor)

      expect(result.kind).toBe('complex')
      expect(result.children![0].kind).toBe('complex')
    })

    it('handles struct with array field', () => {
      const outerStruct = makeStructDataType('StructWithArray', [
        {
          name: 'arr',
          type: {
            definition: 'array',
            value: 'ARRAY [0..1] OF INT',
            data: {
              baseType: { definition: 'base-type', value: 'INT' },
              dimensions: [{ dimension: '0..1' }],
            },
          },
        },
      ])
      const variable = makeUdtVariable('s', 'StructWithArray')
      const debugVars = [
        makeDebugVar('INSTANCE0.SARR[0]', 'INT_ENUM', 90),
        makeDebugVar('INSTANCE0.SARR[1]', 'INT_ENUM', 91),
      ]
      const ctx = makeContext({ debugVariables: debugVars, dataTypes: [outerStruct] })

      const result = traverseVariable(variable, ctx, simpleVisitor)

      expect(result.kind).toBe('complex')
      expect(result.children![0].kind).toBe('array')
    })

    it('skips struct field with array definition but no data', () => {
      const outerStruct = makeStructDataType('StructWithBadArray', [
        {
          name: 'badArr',
          type: { definition: 'array' as const, value: 'ARRAY' },
        },
      ])
      const variable = makeUdtVariable('s', 'StructWithBadArray')
      const ctx = makeContext({ dataTypes: [outerStruct] })

      const result = traverseVariable(variable, ctx, simpleVisitor)

      // badArr has array definition but no data, so it is skipped in struct traversal
      expect(result.kind).toBe('complex')
      expect(result.children).toHaveLength(0)
    })
  })

  describe('array variables', () => {
    it('builds an array node with base-type elements', () => {
      const variable = makeArrayVariable('myArr', 'base-type', 'INT', '1..3')
      const debugVars = [
        makeDebugVar('INSTANCE0.MYARR[0]', 'INT_ENUM', 0),
        makeDebugVar('INSTANCE0.MYARR[1]', 'INT_ENUM', 1),
        makeDebugVar('INSTANCE0.MYARR[2]', 'INT_ENUM', 2),
      ]
      const ctx = makeContext({ debugVariables: debugVars })

      const result = traverseVariable(variable, ctx, simpleVisitor)

      expect(result.kind).toBe('array')
      expect(result.arrayIndices).toEqual([1, 3])
      expect(result.children).toHaveLength(3)
      expect(result.children![0].name).toBe('[1]')
      expect(result.children![2].name).toBe('[3]')
    })

    it('builds an array node with UDT elements', () => {
      const structType = makeStructDataType('Item', [{ name: 'val', type: { definition: 'base-type', value: 'INT' } }])
      const variable = makeArrayVariable('items', 'user-data-type', 'Item', '0..0')
      const debugVars = [makeDebugVar('INSTANCE0.ITEMS[0]VAL', 'INT_ENUM', 100)]
      const ctx = makeContext({ debugVariables: debugVars, dataTypes: [structType] })

      const result = traverseVariable(variable, ctx, simpleVisitor)

      expect(result.kind).toBe('array')
      expect(result.children).toHaveLength(1)
      expect(result.children![0].kind).toBe('complex')
    })

    it('skips array elements when base type is neither base-type nor user-data-type', () => {
      // An array with a derived base type falls through both if branches in the loop
      const variable: PLCVariable = {
        name: 'oddArr',
        class: 'local',
        type: {
          definition: 'array',
          value: 'ARRAY [0..0] OF SomeFB',
          data: {
            baseType: { definition: 'derived' as 'base-type' | 'user-data-type', value: 'SomeFB' },
            dimensions: [{ dimension: '0..0' }],
          },
        },
        location: '',
        documentation: '',
      }
      const ctx = makeContext()

      const result = traverseVariable(variable, ctx, simpleVisitor)

      // Array is created, but element is skipped (no children because neither branch matched)
      expect(result.kind).toBe('array')
      expect(result.children).toHaveLength(0)
    })

    it('returns leaf for array with no dimensions', () => {
      const variable: PLCVariable = {
        name: 'emptyArr',
        class: 'local',
        type: {
          definition: 'array',
          value: 'ARRAY',
          data: {
            baseType: { definition: 'base-type', value: 'INT' },
            dimensions: [],
          },
        },
        location: '',
        documentation: '',
      }
      const ctx = makeContext()

      const result = traverseVariable(variable, ctx, simpleVisitor)

      expect(result.kind).toBe('leaf')
      expect(result.typeName).toBe('ARRAY')
    })

    it('builds an array node with UDT elements that resolve to FB', () => {
      const customFb = makePou('InnerFB', 'function-block', [makeBaseVariable('Q', 'BOOL', 'output')])
      const variable = makeArrayVariable('fbArr', 'user-data-type', 'InnerFB', '0..0')
      const debugVars = [makeDebugVar('INSTANCE0.FBARR[0].Q', 'BOOL_ENUM', 110)]
      const ctx = makeContext({ debugVariables: debugVars, projectPous: [customFb] })

      const result = traverseVariable(variable, ctx, simpleVisitor)

      expect(result.kind).toBe('array')
      expect(result.children).toHaveLength(1)
      // UDT element resolved as FB -> complex node
      expect(result.children![0].kind).toBe('complex')
      expect(result.children![0].children![0].name).toBe('Q')
    })

    it('nests one array level per dimension of a 2-D base-type array', () => {
      const variable: PLCVariable = {
        name: 'grid',
        class: 'local',
        type: {
          definition: 'array',
          value: 'ARRAY [1..2, 0..2] OF INT',
          data: {
            baseType: { definition: 'base-type', value: 'INT' },
            dimensions: [{ dimension: '1..2' }, { dimension: '0..2' }],
          },
        },
        location: '',
        documentation: '',
      }
      const debugVars = [makeDebugVar('INSTANCE0.GRID[2][1]', 'INT', 41)]
      const ctx = makeContext({ debugVariables: debugVars })

      const result = traverseVariable(variable, ctx, simpleVisitor)

      expect(result.kind).toBe('array')
      expect(result.arrayIndices).toEqual([1, 2])
      expect(result.children!.map((c) => c.name)).toEqual(['[1]', '[2]'])
      const row = result.children![1]
      expect(row.kind).toBe('array')
      expect(row.arrayIndices).toEqual([0, 2])
      expect(row.fullPath).toBe('INSTANCE0.GRID[2]')
      expect(row.children!.map((c) => c.name)).toEqual(['[0]', '[1]', '[2]'])
      expect(row.children![1]).toMatchObject({
        kind: 'leaf',
        fullPath: 'INSTANCE0.GRID[2][1]',
        compositeKey: 'Main:grid[2][1]',
        typeName: 'INT',
        debugIndex: 41,
      })
    })

    it('resolves the fields of a 2-D function block array element', () => {
      const customFb = makePou('InnerFB', 'function-block', [makeBaseVariable('Q', 'BOOL', 'output')])
      const variable: PLCVariable = {
        name: 'fbGrid',
        class: 'local',
        type: {
          definition: 'array',
          value: 'ARRAY [1..2, 1..2] OF InnerFB',
          data: {
            baseType: { definition: 'user-data-type', value: 'InnerFB' },
            dimensions: [{ dimension: '1..2' }, { dimension: '1..2' }],
          },
        },
        location: '',
        documentation: '',
      }
      const debugVars = [makeDebugVar('INSTANCE0.FBGRID[2][1].Q', 'BOOL', 77)]
      const ctx = makeContext({ debugVariables: debugVars, projectPous: [customFb] })

      const result = traverseVariable(variable, ctx, simpleVisitor)

      const element = result.children![1].children![0]
      expect(element).toMatchObject({ kind: 'complex', name: '[1]', fullPath: 'INSTANCE0.FBGRID[2][1]' })
      expect(element.children![0]).toMatchObject({ name: 'Q', debugIndex: 77 })
    })

    it('returns leaf for array with invalid dimension format', () => {
      const variable: PLCVariable = {
        name: 'badArr',
        class: 'local',
        type: {
          definition: 'array',
          value: 'ARRAY [bad] OF INT',
          data: {
            baseType: { definition: 'base-type', value: 'INT' },
            dimensions: [{ dimension: 'bad' }],
          },
        },
        location: '',
        documentation: '',
      }
      const ctx = makeContext()

      const result = traverseVariable(variable, ctx, simpleVisitor)

      expect(result.kind).toBe('leaf')
      expect(result.typeName).toBe('ARRAY')
    })
  })

  describe('unknown type definition', () => {
    it('returns leaf for completely unknown type definition', () => {
      const variable: PLCVariable = {
        name: 'weird',
        class: 'local',
        type: { definition: 'something-else' as PLCVariable['type']['definition'], value: 'WHAT' },
        location: '',
        documentation: '',
      }
      const ctx = makeContext()

      const result = traverseVariable(variable, ctx, simpleVisitor)

      expect(result.kind).toBe('leaf')
      expect(result.typeName).toBe('UNKNOWN')
    })
  })

  describe('library STRUCT types', () => {
    const libraries = [...SYSTEM_LIBS, STRUCT_LIBRARY]

    /** Each child of `node` as `<kind> <name>=<debug index>`. */
    const fieldIndexes = (node: SimpleNode | undefined) =>
      node?.children?.map((child) => `${child.kind} ${child.name}=${child.debugIndex}`)

    type Shape = string | { [name: string]: Shape[] }

    /** A leaf as `<name>:<type>`, a complex node as its name keyed to the shapes of its children. */
    const shape = (node: SimpleNode): Shape =>
      node.kind === 'leaf' ? `${node.name}:${node.typeName}` : { [node.name]: (node.children ?? []).map(shape) }

    it('expands a library struct variable, a library FB struct output and a library struct in a project struct', () => {
      const debugVariables = [
        makeDebugVar('INSTANCE0.A.X', 'INT', 1),
        makeDebugVar('INSTANCE0.A.Y', 'INT', 2),
        makeDebugVar('INSTANCE0.FB.O.X', 'INT', 3),
        makeDebugVar('INSTANCE0.FB.O.Y', 'INT', 4),
        makeDebugVar('INSTANCE0.W.INNER.X', 'INT', 5),
        makeDebugVar('INSTANCE0.W.INNER.Y', 'INT', 6),
      ]
      const ctx = makeContext({ debugVariables, dataTypes: [WRAPPER_STRUCT], systemLibraries: libraries })

      const a = traverseVariable(makeUdtVariable('a', 'st_a'), ctx, simpleVisitor)
      const fb = traverseVariable(makeDerivedVariable('fb', 'FB_A'), ctx, simpleVisitor)
      const w = traverseVariable(makeUdtVariable('w', 'S_WRAP'), ctx, simpleVisitor)

      expect(fieldIndexes(a)).toEqual(['leaf X=1', 'leaf Y=2'])
      expect(fieldIndexes(fb.children?.find((c) => c.name === 'O'))).toEqual(['leaf X=3', 'leaf Y=4'])
      expect(fieldIndexes(w.children?.find((c) => c.name === 'INNER'))).toEqual(['leaf X=5', 'leaf Y=6'])
    })

    it('shows a struct type already on the path as a leaf, directly or through another struct (AS1)', () => {
      const ctx = makeContext({ systemLibraries: libraries })

      const loop = traverseVariable(makeUdtVariable('loop', 'ST_LOOP'), ctx, simpleVisitor)
      const p = traverseVariable(makeUdtVariable('p', 'ST_P'), ctx, simpleVisitor)

      expect(shape(loop)).toEqual({ loop: ['V:INT', 'NEXT:ST_LOOP'] })
      expect(shape(p)).toEqual({ p: [{ Q: ['P:ST_P'] }] })
    })

    it('expands two sibling fields of one struct type', () => {
      const ctx = makeContext({ systemLibraries: libraries })

      const pair = traverseVariable(makeUdtVariable('pair', 'ST_PAIR'), ctx, simpleVisitor)

      expect(shape(pair)).toEqual({ pair: [{ LEFT: ['X:INT', 'Y:INT'] }, { RIGHT: ['X:INT', 'Y:INT'] }] })
    })
  })

  describe('library enumerated types', () => {
    /** A leaf as its name, type, debug index and enum members; any other node as its name. */
    const enumVisitor: DebugNodeVisitor<unknown> = {
      visitLeaf: (name, _fullPath, _compositeKey, typeName, debugIndex, enumValues) => ({
        name,
        typeName,
        debugIndex,
        enumValues,
      }),
      visitComplex: (name) => name,
      visitArray: (name) => name,
    }

    it('gives a library enumerated leaf its members with their declared values, in any case (AS3)', () => {
      const ctx = makeContext({
        debugVariables: [makeDebugVar('INSTANCE0.MODE', 'INT', 7)],
        systemLibraries: [...SYSTEM_LIBS, ENUM_LIBRARY],
      })

      const mode = traverseVariable(makeUdtVariable('mode', 'e_mode'), ctx, enumVisitor)

      expect(mode).toEqual({ name: 'mode', typeName: 'INT', debugIndex: 7, enumValues: E_MODE_MEMBERS })
    })
  })
})

describe('traverseNestedType', () => {
  it('delegates to the internal traverseNestedNode for derived types', () => {
    const customFb = makePou('MyFB', 'function-block', [makeBaseVariable('X', 'INT', 'output')])
    const debugVars = [makeDebugVar('INSTANCE0.INST.X', 'INT_ENUM', 0)]
    const ctx = makeContext({ debugVariables: debugVars, projectPous: [customFb] })

    const result = traverseNestedType('inst', 'INSTANCE0.INST', 'Main:inst', 'MyFB', 'derived', ctx, simpleVisitor)

    expect(result.kind).toBe('complex')
    expect(result.children![0].name).toBe('X')
  })

  it('delegates for user-data-type (structure)', () => {
    const structType = makeStructDataType('S', [{ name: 'f', type: { definition: 'base-type', value: 'BOOL' } }])
    const debugVars = [makeDebugVar('INSTANCE0.VARF', 'BOOL_ENUM', 5)]
    const ctx = makeContext({ debugVariables: debugVars, dataTypes: [structType] })

    const result = traverseNestedType('var', 'INSTANCE0.VAR', 'Main:var', 'S', 'user-data-type', ctx, simpleVisitor)

    expect(result.kind).toBe('complex')
    expect(result.children![0].name).toBe('f')
  })

  it('delegates for array type', () => {
    const debugVars = [makeDebugVar('INSTANCE0.ARR[0]', 'INT_ENUM', 10)]
    const ctx = makeContext({ debugVariables: debugVars })
    const arrayData = {
      baseType: { definition: 'base-type' as const, value: 'INT' },
      dimensions: [{ dimension: '0..0' }],
    }

    const result = traverseNestedType(
      'arr',
      'INSTANCE0.ARR',
      'Main:arr',
      'ARRAY',
      'array',
      ctx,
      simpleVisitor,
      arrayData,
    )

    expect(result.kind).toBe('array')
    expect(result.children).toHaveLength(1)
  })

  it('falls through to leaf for unknown nested typeDefinition', () => {
    const ctx = makeContext()

    const result = traverseNestedType('x', 'INSTANCE0.X', 'Main:x', 'SomeType', 'derived', ctx, simpleVisitor)

    // 'derived' with no matching FB definition -> leaf
    expect(result.kind).toBe('leaf')
  })

  it('falls through to leaf for array typeDefinition without arrayData', () => {
    const debugVars = [makeDebugVar('INSTANCE0.ARR', 'INT_ENUM', 42)]
    const ctx = makeContext({ debugVariables: debugVars })

    const result = traverseNestedType(
      'arr',
      'INSTANCE0.ARR',
      'Main:arr',
      'ARRAY',
      'array',
      ctx,
      simpleVisitor,
      // No arrayData passed -> falls through to unknown-type leaf
    )

    expect(result.kind).toBe('leaf')
    expect(result.debugIndex).toBe(42)
  })

  it('resolves standard library FB through isFunctionBlock for UDT child inside struct', () => {
    // Create a struct that has a field of type 'SR' (standard library FB)
    // but declared as user-data-type. isFunctionBlock should detect SR as standard FB.
    const outerStruct = makeStructDataType('StructWithStdFB', [
      { name: 'sr_inst', type: { definition: 'user-data-type', value: 'SR' } },
    ])
    const variable = makeUdtVariable('s', 'StructWithStdFB')
    const debugVars = [
      makeDebugVar('INSTANCE0.SSR_INST.S1', 'BOOL_ENUM', 100),
      makeDebugVar('INSTANCE0.SSR_INST.R', 'BOOL_ENUM', 101),
      makeDebugVar('INSTANCE0.SSR_INST.Q1', 'BOOL_ENUM', 102),
    ]
    const ctx = makeContext({ debugVariables: debugVars, dataTypes: [outerStruct] })

    const result = traverseVariable(variable, ctx, simpleVisitor)

    expect(result.kind).toBe('complex')
    // SR resolved as FB through isFunctionBlock -> the child is a complex node
    expect(result.children![0].kind).toBe('complex')
    expect(result.children![0].children).toHaveLength(3)
  })

  it('resolves standard library FB in array element user-data-type', () => {
    // Array of SR (standard library FB)
    const variable = makeArrayVariable('arr', 'user-data-type', 'SR', '0..0')
    const debugVars = [
      makeDebugVar('INSTANCE0.ARR[0].S1', 'BOOL_ENUM', 200),
      makeDebugVar('INSTANCE0.ARR[0].R', 'BOOL_ENUM', 201),
      makeDebugVar('INSTANCE0.ARR[0].Q1', 'BOOL_ENUM', 202),
    ]
    const ctx = makeContext({ debugVariables: debugVars })

    const result = traverseVariable(variable, ctx, simpleVisitor)

    expect(result.kind).toBe('array')
    expect(result.children).toHaveLength(1)
    expect(result.children![0].kind).toBe('complex')
  })
})

describe('resolveLeafType', () => {
  it('returns the project type unchanged when no debug variable is provided', () => {
    expect(resolveLeafType('INT', null)).toBe('INT')
    expect(resolveLeafType('Irrigation_State', null)).toBe('Irrigation_State')
  })

  it('returns the project type when debug variable has no type', () => {
    const debugVar: DebugVariableEntry = { name: 'x', type: '', index: 0 }
    expect(resolveLeafType('REAL', debugVar)).toBe('REAL')
  })

  it('strips _ENUM suffix from MatIEC-shaped debug type', () => {
    const debugVar: DebugVariableEntry = { name: 'x', type: 'INT_ENUM', index: 0 }
    expect(resolveLeafType('Irrigation_State', debugVar)).toBe('INT')
  })

  it('strips _O_ENUM suffix (output enum)', () => {
    const debugVar: DebugVariableEntry = { name: 'q', type: 'BOOL_O_ENUM', index: 0 }
    expect(resolveLeafType('SomeEnum', debugVar)).toBe('BOOL')
  })

  it('strips _P_ENUM suffix (param enum)', () => {
    const debugVar: DebugVariableEntry = { name: 'p', type: 'DINT_P_ENUM', index: 0 }
    expect(resolveLeafType('OtherEnum', debugVar)).toBe('DINT')
  })

  it('only strips the _O_ENUM/_P_ENUM at the end, not in the middle', () => {
    // Underscore-rich names like FOO_O_ENUM_BAR are not enum-suffixed and
    // should pass through unchanged (the regex anchors with $).
    const debugVar: DebugVariableEntry = { name: 'x', type: 'FOO_O_ENUM_BAR', index: 0 }
    expect(resolveLeafType('whatever', debugVar)).toBe('FOO_O_ENUM_BAR')
  })

  it('returns the debug type as-is when it has no _ENUM suffix', () => {
    const debugVar: DebugVariableEntry = { name: 'x', type: 'WORD', index: 0 }
    expect(resolveLeafType('WORD', debugVar)).toBe('WORD')
  })
})

describe('lookupEnumValues', () => {
  const enumDataType: PLCDataType = {
    name: 'TrafficLight',
    derivation: 'enumerated',
    values: [{ description: 'RED' }, { description: 'YELLOW' }, { description: 'GREEN' }],
  }

  const structDataType: PLCDataType = {
    name: 'PointStruct',
    derivation: 'structure',
    variable: [],
  }

  const TRAFFIC_LIGHT_MEMBERS = [
    { name: 'RED', value: 0 },
    { name: 'YELLOW', value: 1 },
    { name: 'GREEN', value: 2 },
  ]

  it('returns each member description with its index as value, in declaration order, for an enum match', () => {
    expect(lookupEnum('TrafficLight', [enumDataType], [])).toEqual(TRAFFIC_LIGHT_MEMBERS)
  })

  it('matches case-insensitively', () => {
    expect(lookupEnum('trafficlight', [enumDataType], [])).toEqual(TRAFFIC_LIGHT_MEMBERS)
    expect(lookupEnum('TRAFFICLIGHT', [enumDataType], [])).toEqual(TRAFFIC_LIGHT_MEMBERS)
  })

  it('returns undefined when the named type is not enumerated', () => {
    expect(lookupEnum('PointStruct', [structDataType], [])).toBeUndefined()
  })

  it('returns undefined when no data type matches the name', () => {
    expect(lookupEnum('Unknown', [enumDataType], [])).toBeUndefined()
  })

  it('returns undefined for an empty data-types array', () => {
    expect(lookupEnum('TrafficLight', [], [])).toBeUndefined()
  })

  it('finds the right enum among many data types', () => {
    const otherEnum: PLCDataType = {
      name: 'AnotherEnum',
      derivation: 'enumerated',
      values: [{ description: 'A' }, { description: 'B' }],
    }
    expect(lookupEnum('TrafficLight', [otherEnum, structDataType, enumDataType], [])).toEqual(TRAFFIC_LIGHT_MEMBERS)
  })

  it('returns undefined when an enum has no members', () => {
    const empty: PLCDataType = { name: 'Empty', derivation: 'enumerated', values: [] }
    expect(lookupEnum('Empty', [empty], [])).toBeUndefined()
  })
})
