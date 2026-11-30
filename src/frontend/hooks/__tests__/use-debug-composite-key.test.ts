import type { PLCGlobalVariableList, PLCPou, PLCVariable } from '@root/middleware/shared/ports/types'
import { renderHook } from '@testing-library/react'

import type { OpenPLCStore } from '../../store'
import { createStoreWrapper, createTestStore } from '../../store/testing'
import { useDebugCompositeKey } from '../use-debug-composite-key'

function variable(name: string, cls: PLCVariable['class']): PLCVariable {
  return { name, class: cls, type: { definition: 'base-type', value: 'BOOL' }, location: '', documentation: '' }
}

function pou(name: string, pouType: PLCPou['pouType'], variables: PLCVariable[]): PLCPou {
  return { name, pouType, interface: { variables }, body: { language: 'ld', value: '' } }
}

function seed(store: OpenPLCStore, pous: PLCPou[], editorName: string, gvls: PLCGlobalVariableList[] = []) {
  store.setState((s) => ({
    project: { ...s.project, data: { ...s.project.data, pous, globalVariableLists: gvls } },
    editor: {
      type: 'plc-graphical',
      meta: { name: editorName, path: `/pous/${editorName}`, language: 'ld', pouType: 'program' },
      variable: { display: 'table', description: '', classFilter: 'All', selectedRow: '-1' },
      graphical: { language: 'ld', openedRungs: [] },
    },
  }))
}

function renderKey(store: OpenPLCStore) {
  return renderHook(() => useDebugCompositeKey(), { wrapper: createStoreWrapper(store) }).result.current
}

describe('useDebugCompositeKey', () => {
  const equipment: PLCGlobalVariableList = { name: 'Equipment', variables: [variable('Motor2', 'global')] }

  it('keys locals by the program name', () => {
    const store = createTestStore()
    seed(store, [pou('IO_matching', 'program', [variable('Y0', 'local')])], 'IO_matching', [equipment])

    expect(renderKey(store)('Y0')).toBe('IO_matching:Y0')
  })

  it('keys a VAR_EXTERNAL struct member by the canonical global key', () => {
    const store = createTestStore()
    seed(store, [pou('IO_matching', 'program', [variable('Motor1', 'external')])], 'IO_matching')

    expect(renderKey(store)('Motor1.Running')).toBe('Config0:Motor1.Running')
  })

  it('keys a global variable list member by the canonical global key', () => {
    const store = createTestStore()
    seed(store, [pou('IO_matching', 'program', [])], 'IO_matching', [equipment])

    expect(renderKey(store)('Equipment.Motor2.Running')).toBe('Config0:Equipment.Motor2.Running')
  })

  it('resolves globals in a function block regardless of the selected instance, locals through it', () => {
    const store = createTestStore()
    seed(
      store,
      [pou('Motor_Control', 'function-block', [variable('Motor1', 'external'), variable('Out', 'local')])],
      'Motor_Control',
    )
    store.getState().workspaceActions.setFbDebugInstances(
      new Map([
        [
          'MOTOR_CONTROL',
          [
            {
              fbTypeName: 'Motor_Control',
              programName: 'main',
              programInstanceName: 'INSTANCE0',
              fbVariableName: 'mc',
              key: 'main.mc',
            },
          ],
        ],
      ]),
    )
    store.getState().workspaceActions.setFbSelectedInstance('MOTOR_CONTROL', 'main.mc')

    const getKey = renderKey(store)
    expect(getKey('Motor1.Running')).toBe('Config0:Motor1.Running')
    expect(getKey('Out')).toBe('main:mc.Out')
  })
})
