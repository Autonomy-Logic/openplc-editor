import { createStoreWrapper, createTestStore } from '@root/frontend/store/testing'
import { STRUCT_LIBRARY, WRAPPER_STRUCT } from '@root/frontend/utils/__tests__/fixtures/library-structs'
import { GLOBAL_SCOPE_POU } from '@root/frontend/utils/opcua/resolve-indices'
import type { VariableTreeNode } from '@root/frontend/utils/opcua/types'
import type { PLCVariable } from '@root/middleware/shared/ports/types'
import { renderHook } from '@testing-library/react'

import { findTreeNodeById, useProjectVariables } from '../hooks/use-project-variables'

/** A variable of class `cls` and type `type`. */
const variable = (name: string, type: PLCVariable['type'], cls: PLCVariable['class'] = 'local'): PLCVariable => ({
  name,
  class: cls,
  type,
  location: '',
  documentation: '',
})

/** The picker tree of a project with program `main` holding `variables`, the given globals, and listing `STRUCT_LIBRARY`. */
const pickerTree = (variables: PLCVariable[], globalVariables: PLCVariable[] = []): VariableTreeNode[] => {
  const store = createTestStore()
  store.getState().projectActions.setProject({
    meta: { name: 'test', type: 'plc-project', path: '/test' },
    data: {
      dataTypes: [WRAPPER_STRUCT],
      pous: [
        {
          name: 'main',
          pouType: 'program',
          interface: { variables },
          body: { language: 'st', value: '' },
          documentation: '',
        },
      ],
      globalVariableLists: [],
      servers: [],
      remoteDevices: [],
      configurations: {
        resource: {
          tasks: [{ name: 'task0', triggering: 'Cyclic', interval: 'T#20ms', priority: 1 }],
          instances: [{ name: 'instance0', task: 'task0', program: 'main' }],
          globalVariables,
        },
      },
    },
  })
  store.getState().libraryActions.setSystemLibraries([...store.getState().libraries.system, STRUCT_LIBRARY])
  store.getState().libraryActions.enableLibrary(STRUCT_LIBRARY.name)

  const { result } = renderHook(() => useProjectVariables(), { wrapper: createStoreWrapper(store) })
  return result.current
}

/** A node's kind with each child as `[name, kind, selectable]`. */
const structure = (node: VariableTreeNode | undefined) =>
  node && { type: node.type, fields: node.children?.map((child) => [child.name, child.type, child.isSelectable]) }

describe('the OPC-UA variable picker with library STRUCT types', () => {
  it('lists a library STRUCT global, program variable, FB output and project struct field with selectable fields', () => {
    const stA: PLCVariable['type'] = { definition: 'user-data-type', value: 'ST_A' }
    const tree = pickerTree(
      [
        variable('a', stA),
        variable('fb', { definition: 'derived', value: 'FB_A' }),
        variable('w', { definition: 'user-data-type', value: 'S_WRAP' }),
      ],
      [variable('g', stA, 'global')],
    )
    const expected = {
      type: 'structure',
      fields: [
        ['X', 'variable', true],
        ['Y', 'variable', true],
      ],
    }

    expect(structure(findTreeNodeById(tree, `${GLOBAL_SCOPE_POU}-g`))).toEqual(expected)
    expect(structure(findTreeNodeById(tree, 'main-a'))).toEqual(expected)
    expect(structure(findTreeNodeById(tree, 'main-fb.O'))).toEqual(expected)
    expect(structure(findTreeNodeById(tree, 'main-w.INNER'))).toEqual(expected)
  })

  it('shows a struct type already on the path as a plain entry with no children (AS1)', () => {
    const tree = pickerTree([variable('loop', { definition: 'user-data-type', value: 'ST_LOOP' })])

    expect(findTreeNodeById(tree, 'main-loop')?.children).toEqual([
      {
        id: 'main-loop.V',
        name: 'V',
        type: 'variable',
        variableType: 'INT',
        pouName: 'main',
        variablePath: 'loop.V',
        isSelectable: true,
      },
      {
        id: 'main-loop.NEXT',
        name: 'NEXT',
        type: 'variable',
        variableType: 'ST_LOOP',
        pouName: 'main',
        variablePath: 'loop.NEXT',
        isSelectable: false,
      },
    ])
  })
})

describe('the OPC-UA variable picker and installed libraries', () => {
  it('does not expand a struct of an installed library the project does not list', () => {
    const store = createTestStore()
    store.getState().projectActions.setProject({
      meta: { name: 'test', type: 'plc-project', path: '/test' },
      data: {
        dataTypes: [],
        pous: [
          {
            name: 'main',
            pouType: 'program',
            interface: { variables: [variable('a', { definition: 'user-data-type', value: 'ST_A' })] },
            body: { language: 'st', value: '' },
            documentation: '',
          },
        ],
        globalVariableLists: [],
        servers: [],
        remoteDevices: [],
        configurations: {
          resource: {
            tasks: [{ name: 'task0', triggering: 'Cyclic', interval: 'T#20ms', priority: 1 }],
            instances: [{ name: 'instance0', task: 'task0', program: 'main' }],
            globalVariables: [],
          },
        },
      },
    })
    store.getState().libraryActions.setSystemLibraries([...store.getState().libraries.system, STRUCT_LIBRARY])

    const { result } = renderHook(() => useProjectVariables(), { wrapper: createStoreWrapper(store) })
    expect(findTreeNodeById(result.current, 'main-a')?.children).toBeUndefined()
  })
})
