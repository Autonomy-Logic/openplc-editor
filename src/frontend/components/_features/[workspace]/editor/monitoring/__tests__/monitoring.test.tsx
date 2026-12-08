import { createStoreWrapper, createTestStore } from '@root/frontend/store/testing'
import type { DebugTreeNode, PLCVariable } from '@root/middleware/shared/ports/types'
import { act, fireEvent, render, screen, within } from '@testing-library/react'

import { MonitoringEditor } from '..'

const variable = (name: string, type = 'BOOL'): PLCVariable => ({
  name,
  class: 'local',
  type: { definition: 'base-type', value: type },
  location: '',
  documentation: '',
  debug: false,
})

const leaf = (compositeKey: string, name: string, type: string, debugIndex: number): DebugTreeNode => ({
  name,
  fullPath: compositeKey.replace(':', '.'),
  compositeKey,
  type,
  isComplex: false,
  debugIndex,
})

const motor: DebugTreeNode = {
  name: 'motor',
  fullPath: 'main.motor',
  compositeKey: 'main:motor',
  type: 'MOTOR_CTRL',
  isComplex: true,
  children: [leaf('main:motor.run', 'run', 'BOOL', 2), leaf('main:motor.speed', 'speed', 'INT', 3)],
}

type Forced = [string, string, string, string]

function renderScreen(options: { sessionOpen?: boolean } = {}) {
  const store = createTestStore()

  store.getState().projectActions.setProject({
    meta: { name: 'tank', type: 'plc-project', path: '/tank' },
    data: {
      dataTypes: [],
      pous: [
        {
          name: 'main',
          pouType: 'program',
          interface: { variables: [variable('motor'), variable('level', 'INT')] },
          body: { language: 'st', value: '' },
          documentation: '',
        },
      ],
      globalVariableLists: [],
      servers: [],
      remoteDevices: [],
      configurations: { resource: { tasks: [], instances: [], globalVariables: [] } },
    },
  })

  store.getState().fileActions.setFiles({
    files: { Resource: { type: 'resource', filePath: 'Resource', saved: true } },
  })

  const { workspaceActions } = store.getState()
  workspaceActions.setDebugVariableTree(
    new Map([
      ['main:motor', motor],
      ['main:motor.run', motor.children?.[0] as DebugTreeNode],
      ['main:motor.speed', motor.children?.[1] as DebugTreeNode],
      ['main:level', leaf('main:level', 'level', 'INT', 4)],
    ]),
  )
  workspaceActions.setDebugVariableIndexes(
    new Map([
      ['main.motor.run', 2],
      ['main.motor.speed', 3],
      ['main.level', 4],
    ]),
  )
  if (options.sessionOpen !== false) workspaceActions.setDebuggerVisible(true)

  const forced: Forced[] = []
  const onForceVariable = (
    compositeKey: string,
    variableType: string,
    value?: boolean,
    _valueBuffer?: Uint8Array,
    lookupKey?: string,
  ) => {
    forced.push([compositeKey, variableType, String(value), lookupKey ?? ''])
    return Promise.resolve()
  }

  const view = render(<MonitoringEditor onForceVariable={onForceVariable} />, { wrapper: createStoreWrapper(store) })

  return { store, forced, unmount: view.unmount }
}

const dropTag = (target: HTMLElement, compositeKey: string) => {
  fireEvent.drop(target, { dataTransfer: { getData: () => compositeKey } })
}

const canvas = (): HTMLElement => screen.getByLabelText('Monitoring canvas')

const tableOf = (name: string): HTMLElement => screen.getByLabelText(`Monitor table ${name}`)

const rowOf = (label: string): HTMLElement => {
  const row = screen.getByText(label).closest('tr')
  if (!(row instanceof HTMLElement)) throw new Error(`no row for ${label}`)
  return row
}

describe('MonitoringEditor', () => {
  it('opens empty, inviting the user to drag a tag in', () => {
    renderScreen()

    expect(screen.getByText('Drag a tag here to open a table.')).toBeTruthy()
    expect(screen.getByText('0 tables, 0 tags')).toBeTruthy()
  })

  it('lists the project tags by scope, with its members under the struct', () => {
    renderScreen()

    expect(screen.getByLabelText('Scope main')).toBeTruthy()
    expect(screen.getByLabelText('Tag motor')).toBeTruthy()

    act(() => {
      fireEvent.click(screen.getByLabelText('Expand motor in the tree'))
    })

    expect(screen.getByLabelText('Tag run')).toBeTruthy()
    expect(screen.getByLabelText('Tag speed')).toBeTruthy()
  })

  it('opens an empty table from the toolbar button', () => {
    const { store } = renderScreen()

    act(() => {
      fireEvent.click(screen.getByText('New table'))
    })

    expect(screen.getByLabelText('Monitor table Table 1')).toBeTruthy()
    expect(screen.getByText('1 table, 0 tags')).toBeTruthy()
    expect(store.getState().project.data.monitor?.tables).toHaveLength(1)
  })

  it('opens a table where the tag was dropped and saves it with the project', () => {
    const { store } = renderScreen()

    act(() => dropTag(canvas(), 'main:motor'))

    expect(screen.getByText('main.motor')).toBeTruthy()
    expect(store.getState().project.data.monitor?.tables).toHaveLength(1)
    expect(store.getState().project.data.monitor?.tables[0].entries).toEqual(['main:motor'])
    expect(store.getState().files.Resource.saved).toBe(false)
  })

  it('adds a tag dropped on a table that is already open instead of opening another', () => {
    const { store } = renderScreen()

    act(() => dropTag(canvas(), 'main:motor'))
    act(() => dropTag(tableOf('Table 1'), 'main:level'))

    expect(store.getState().project.data.monitor?.tables).toHaveLength(1)
    expect(store.getState().project.data.monitor?.tables[0].entries).toEqual(['main:motor', 'main:level'])
  })

  it('sends a double-clicked tag to the table in focus', () => {
    const { store } = renderScreen()

    act(() => dropTag(canvas(), 'main:motor'))
    act(() => {
      fireEvent.doubleClick(screen.getByLabelText('Tag level'))
    })

    expect(store.getState().project.data.monitor?.tables[0].entries).toEqual(['main:motor', 'main:level'])
  })

  it('shows a dropped struct as one row with an arrow, the way the debugger reads', () => {
    renderScreen()

    act(() => dropTag(canvas(), 'main:motor'))

    expect(within(rowOf('main.motor')).getByText('...')).toBeTruthy()
    expect(screen.queryByText('speed')).toBeNull()

    act(() => {
      fireEvent.click(screen.getByLabelText('Expand motor'))
    })

    expect(screen.getByText('run')).toBeTruthy()
    expect(screen.getByText('speed')).toBeTruthy()
  })

  it('polls only the rows a table shows, and stops when the screen closes', () => {
    const { store, unmount } = renderScreen()

    act(() => dropTag(canvas(), 'main:motor'))
    expect(store.getState().workspace.debugMonitorKeys).toEqual(['main:motor'])

    act(() => {
      fireEvent.click(screen.getByLabelText('Expand motor'))
    })
    expect(store.getState().workspace.debugMonitorKeys).toEqual(['main:motor', 'main:motor.run', 'main:motor.speed'])

    act(() => unmount())
    expect(store.getState().workspace.debugMonitorKeys).toEqual([])
  })

  it('reads a BOOL as green text while it is TRUE and red while it is FALSE', () => {
    const { store } = renderScreen()

    act(() => dropTag(canvas(), 'main:motor'))
    act(() => {
      fireEvent.click(screen.getByLabelText('Expand motor'))
    })
    act(() => {
      store.getState().workspaceActions.setDebugValues({
        boolValues: new Map([['main:motor.run', 'TRUE']]),
        nonBoolValues: new Map([['main:motor.speed', '1200']]),
      })
    })

    expect(within(rowOf('run')).getByText('TRUE').className).toContain('text-green-600')
    expect(within(rowOf('speed')).getByText('1200')).toBeTruthy()

    act(() => {
      store.getState().workspaceActions.setDebugValues({ boolValues: new Map([['main:motor.run', 'FALSE']]) })
    })

    expect(within(rowOf('run')).getByText('FALSE').className).toContain('text-red-600')
  })

  it('forces a BOOL from the menu of its own row', () => {
    const { forced } = renderScreen()

    act(() => dropTag(canvas(), 'main:motor'))
    act(() => {
      fireEvent.click(screen.getByLabelText('Expand motor'))
    })
    act(() => {
      fireEvent.click(screen.getByLabelText('Force run'))
    })
    act(() => {
      fireEvent.click(screen.getByText('Force TRUE'))
    })

    expect(forced).toEqual([['main:motor.run', 'BOOL', 'true', 'main.motor.run']])
  })

  it('forces a numeric value typed in the menu, and releases it afterwards', () => {
    const { store, forced } = renderScreen()

    act(() => dropTag(canvas(), 'main:motor'))
    act(() => {
      fireEvent.click(screen.getByLabelText('Expand motor'))
    })
    act(() => {
      fireEvent.click(screen.getByLabelText('Force speed'))
    })
    act(() => {
      fireEvent.change(screen.getByLabelText('Force value for speed'), { target: { value: '900' } })
    })
    act(() => {
      fireEvent.keyDown(screen.getByLabelText('Force value for speed'), { key: 'Enter' })
    })

    expect(forced[0][0]).toBe('main:motor.speed')
    expect(forced[0][1]).toBe('INT')

    act(() => {
      store.getState().workspaceActions.setDebugForcedVariables(new Map([['main:motor.speed', true]]))
    })
    act(() => {
      fireEvent.click(screen.getByLabelText('Force speed'))
    })
    act(() => {
      fireEvent.click(screen.getByText('Release force'))
    })

    expect(forced[1]).toEqual(['main:motor.speed', 'INT', 'undefined', 'main.motor.speed'])
  })

  it('offers no force while no session is open', () => {
    renderScreen({ sessionOpen: false })

    act(() => dropTag(canvas(), 'main:level'))

    expect(screen.queryByLabelText('Force level')).toBeNull()
    expect(screen.getByText('Values appear once the PLC is running.')).toBeTruthy()
  })

  it('drops one tag from a table, and closes the table itself', () => {
    const { store } = renderScreen()

    act(() => dropTag(canvas(), 'main:motor'))
    act(() => dropTag(tableOf('Table 1'), 'main:level'))
    act(() => {
      fireEvent.click(screen.getByLabelText('Remove main.level'))
    })

    expect(store.getState().project.data.monitor?.tables[0].entries).toEqual(['main:motor'])

    act(() => {
      fireEvent.click(screen.getByLabelText('Close Table 1'))
    })

    expect(store.getState().project.data.monitor?.tables).toEqual([])
  })

  it('forgets a tag the project no longer declares, but only while a session can tell', () => {
    const stale = {
      id: 'table-1',
      name: 'Motors',
      entries: ['main:motor', 'main:gone'],
      x: 0,
      y: 0,
      width: 460,
      height: 260,
    }

    const offline = renderScreen({ sessionOpen: false })
    act(() => {
      offline.store.getState().projectActions.setMonitorLayout({ tables: [stale] })
    })
    expect(offline.store.getState().project.data.monitor?.tables[0].entries).toEqual(['main:motor', 'main:gone'])
    act(() => offline.unmount())

    const online = renderScreen()
    act(() => {
      online.store.getState().projectActions.setMonitorLayout({ tables: [stale] })
    })
    expect(online.store.getState().project.data.monitor?.tables[0].entries).toEqual(['main:motor'])
  })

  it('moves a table by its header and keeps where the user left it', () => {
    const { store } = renderScreen()

    act(() => dropTag(canvas(), 'main:motor'))
    const header = screen.getByText('Table 1')

    act(() => {
      fireEvent.mouseDown(header, { clientX: 100, clientY: 100 })
    })
    act(() => {
      fireEvent.mouseMove(document, { clientX: 260, clientY: 220 })
    })
    act(() => {
      fireEvent.mouseUp(document, { clientX: 260, clientY: 220 })
    })

    expect(store.getState().project.data.monitor?.tables[0]).toMatchObject({ x: 176, y: 136 })
  })

  it('leaves the project untouched when the header is clicked without a drag', () => {
    const { store } = renderScreen()

    act(() => dropTag(canvas(), 'main:motor'))
    act(() => {
      store.getState().fileActions.updateFile({ name: 'Resource', saved: true })
    })

    const header = screen.getByText('Table 1')
    act(() => {
      fireEvent.mouseDown(header, { clientX: 100, clientY: 100 })
    })
    act(() => {
      fireEvent.mouseUp(document, { clientX: 100, clientY: 100 })
    })

    expect(store.getState().files.Resource.saved).toBe(true)
  })

  it('resizes a table from its corner, never past its minimum', () => {
    const { store } = renderScreen()

    act(() => dropTag(canvas(), 'main:motor'))
    const handle = screen.getByLabelText('Resize Table 1')

    act(() => {
      fireEvent.mouseDown(handle, { clientX: 500, clientY: 400 })
    })
    act(() => {
      fireEvent.mouseUp(document, { clientX: 600, clientY: 480 })
    })
    expect(store.getState().project.data.monitor?.tables[0]).toMatchObject({ width: 560, height: 340 })

    act(() => {
      fireEvent.mouseDown(handle, { clientX: 500, clientY: 400 })
    })
    act(() => {
      fireEvent.mouseUp(document, { clientX: 0, clientY: 0 })
    })
    expect(store.getState().project.data.monitor?.tables[0]).toMatchObject({ width: 260, height: 140 })
  })

  it('resizes a table from its left edge, which moves it so the right edge stays put', () => {
    const { store } = renderScreen()

    act(() => {
      store.getState().projectActions.setMonitorLayout({
        tables: [{ id: 't1', name: 'Table 1', entries: ['main:motor'], x: 120, y: 80, width: 460, height: 260 }],
      })
    })

    act(() => {
      fireEvent.mouseDown(screen.getByLabelText('Resize Table 1 from the left'), { clientX: 500, clientY: 400 })
    })
    act(() => {
      fireEvent.mouseUp(document, { clientX: 460, clientY: 400 })
    })

    expect(store.getState().project.data.monitor?.tables[0]).toMatchObject({ x: 80, y: 80, width: 500, height: 260 })

    act(() => {
      fireEvent.mouseDown(screen.getByLabelText('Resize Table 1 from the top right'), { clientX: 500, clientY: 400 })
    })
    act(() => {
      fireEvent.mouseUp(document, { clientX: 560, clientY: 360 })
    })

    expect(store.getState().project.data.monitor?.tables[0]).toMatchObject({ x: 80, y: 40, width: 560, height: 300 })
  })

  it('keeps a tag the tree cannot resolve on screen, marked, so the table never loses a row silently', () => {
    const { store } = renderScreen({ sessionOpen: false })

    act(() => {
      store.getState().projectActions.setMonitorLayout({
        tables: [{ id: 't1', name: 'Motors', entries: ['main:gone'], x: 0, y: 0, width: 460, height: 260 }],
      })
    })

    expect(screen.getByText('main.gone')).toBeTruthy()
    expect(screen.getByLabelText('Remove main.gone')).toBeTruthy()
  })

  it('renames a table from its header', () => {
    const { store } = renderScreen()

    act(() => dropTag(canvas(), 'main:motor'))
    act(() => {
      fireEvent.doubleClick(screen.getByText('Table 1'))
    })
    act(() => {
      fireEvent.change(screen.getByLabelText('Rename Table 1'), { target: { value: 'Motors' } })
    })
    act(() => {
      fireEvent.keyDown(screen.getByLabelText('Rename Table 1'), { key: 'Enter' })
    })

    expect(store.getState().project.data.monitor?.tables[0].name).toBe('Motors')
  })
})
