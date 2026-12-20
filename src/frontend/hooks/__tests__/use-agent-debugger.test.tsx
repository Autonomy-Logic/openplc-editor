import type { OpenPLCStore } from '@root/frontend/store'
import { createStoreWrapper, createTestPorts, createTestStore } from '@root/frontend/store/testing'
import { type AgentDebugger, getAgentDebugger } from '@root/middleware/shared/ports/agent-debugger'
import { EDITOR_CAPABILITIES } from '@root/middleware/shared/ports/platform-capabilities'
import type { BoardInfo, DebugSetResult, DebugVariableResult } from '@root/middleware/shared/ports/types'
import { renderHook } from '@testing-library/react'

import type { PlcControlResult } from '../../../backend/shared/debug/types'
import { useAgentDebugger, type UseAgentDebuggerArgs } from '../use-agent-debugger'

const board = (compiler: string): BoardInfo => ({ compiler, core: '', preview: '', specs: {} })

const BOARDS = new Map<string, BoardInfo>([
  ['Sim', board('simulator')],
  ['Runtime', board('openplc-compiler')],
  ['Uno', { ...board('arduino-cli'), capabilities: { plcStateControl: false } }],
])

interface Stand {
  store: OpenPLCStore
  events: string[]
  simulatorRunning: boolean
  /** What the stand-in build does: its result, and whether it launches the simulator with a session. */
  build: { result: boolean; launch: boolean | null; opens: boolean }
  /** What the stand-in Debugger button does. */
  deviceOpens: boolean
  busy: boolean
  plc: PlcControlResult | undefined
  refs: Pick<UseAgentDebuggerArgs, 'agentDrivenRef' | 'pendingSimulatorDebugRef' | 'simulatorLaunchRef'>
}

type Rig = Stand & { controls: AgentDebugger; unmount: () => void }

function setUp(boardName: string): Rig {
  const store = createTestStore()
  store.getState().deviceActions.setAvailableOptions({ availableBoards: BOARDS })
  store.getState().deviceActions.setDeviceBoard(boardName)
  const rig: Stand = {
    store,
    events: [],
    simulatorRunning: false,
    build: { result: true, launch: true, opens: true },
    deviceOpens: true,
    busy: false,
    plc: { success: true, state: 0 },
    refs: {
      agentDrivenRef: { current: false },
      pendingSimulatorDebugRef: { current: false },
      simulatorLaunchRef: { current: null },
    },
  }
  const ports = createTestPorts({
    capabilities: EDITOR_CAPABILITIES,
    simulator: { isRunning: () => rig.simulatorRunning },
    debugger: {
      getVariablesList: (indexes: number[]): Promise<DebugVariableResult> => {
        rig.events.push(`read ${indexes.join(',')}`)
        return Promise.resolve({ success: true, data: [1] })
      },
      setVariable: (index: number, force: boolean): Promise<DebugSetResult> => {
        rig.events.push(`${force ? 'force' : 'release'} ${index}`)
        return Promise.resolve({ success: true })
      },
      setPlcState: (state: 'RUNNING' | 'STOPPED'): Promise<PlcControlResult> => {
        rig.events.push(`plc ${state}`)
        return rig.plc === undefined ? Promise.reject(new Error('link lost')) : Promise.resolve(rig.plc)
      },
    },
  })
  const args: UseAgentDebuggerArgs = {
    debugSession: {
      connectAndStart: () => Promise.resolve({ success: true }),
      stopSession: () => {
        rig.events.push('stop session')
        store.getState().workspaceActions.clearDebugState()
        return Promise.resolve()
      },
      forceVariable: () => Promise.resolve(true),
      debugTreesRef: { current: {} },
    },
    simulatorRun: {
      isBusy: false,
      isRunning: false,
      launch: () => Promise.resolve(true),
      stop: () => {
        rig.events.push('stop simulator')
        rig.simulatorRunning = false
        store.getState().workspaceActions.clearDebugState()
        return Promise.resolve()
      },
    },
    build: () => {
      rig.events.push(
        `build agent=${String(rig.refs.agentDrivenRef.current)} attach=${String(rig.refs.pendingSimulatorDebugRef.current)}`,
      )
      if (!rig.build.result) store.getState().consoleActions.addLog({ level: 'error', message: 'main: undeclared X' })
      if (rig.build.launch !== null) {
        if (rig.build.opens) store.getState().workspaceActions.setDebuggerVisible(true)
        rig.simulatorRunning = rig.build.launch
        rig.refs.simulatorLaunchRef.current = Promise.resolve(rig.build.launch)
      }
      return Promise.resolve(rig.build.result)
    },
    startDeviceSession: () => {
      rig.events.push(`debugger button agent=${String(rig.refs.agentDrivenRef.current)}`)
      if (rig.deviceOpens) store.getState().workspaceActions.setDebuggerVisible(true)
      return Promise.resolve()
    },
    isBusy: () => rig.busy,
    ...rig.refs,
  }
  const { unmount } = renderHook(() => useAgentDebugger(args), { wrapper: createStoreWrapper(store, ports) })
  const controls = getAgentDebugger()
  if (!controls) throw new Error('the hook registered no controls')
  return Object.assign(rig, { controls, unmount })
}

const isOpen = (rig: Rig): boolean => rig.store.getState().workspace.isDebuggerVisible

describe('useAgentDebugger', () => {
  it('registers the controls while it is mounted', () => {
    const rig = setUp('Sim')
    expect(getAgentDebugger()).toBe(rig.controls)
    rig.unmount()
    expect(getAgentDebugger()).toBeNull()
  })

  it('describes the simulator, and a device by what it reported', () => {
    const simulator = setUp('Sim')
    expect(simulator.controls.target()).toEqual({
      board: 'Sim',
      simulator: true,
      plcState: 'STOPPED',
      plcStateControl: false,
    })
    simulator.simulatorRunning = true
    expect(simulator.controls.target().plcState).toBe('RUNNING')
    simulator.unmount()

    const device = setUp('Runtime')
    expect(device.controls.target()).toEqual({
      board: 'Runtime',
      simulator: false,
      plcState: 'UNKNOWN',
      plcStateControl: true,
    })
    device.store.getState().deviceActions.setPlcRuntimeStatus('STOPPED')
    expect(device.controls.target().plcState).toBe('STOPPED')
  })

  it('opens the simulator session with a build that attaches the debugger, marked as asked by the agent', async () => {
    const rig = setUp('Sim')
    expect(await rig.controls.open()).toEqual({ ok: true })
    expect(rig.events).toEqual(['build agent=true attach=true'])
    expect(isOpen(rig)).toBe(true)
    expect(rig.refs.agentDrivenRef.current).toBe(false)
    expect(rig.refs.pendingSimulatorDebugRef.current).toBe(false)
    expect(await rig.controls.open()).toEqual({ ok: true })
    expect(rig.events).toHaveLength(1)
  })

  it('stops a simulator left running before it builds again', async () => {
    const rig = setUp('Sim')
    rig.simulatorRunning = true
    await rig.controls.open()
    expect(rig.events).toEqual(['stop simulator', 'build agent=true attach=true'])
  })

  it('reports a failed build with the errors the console got', async () => {
    const rig = setUp('Sim')
    rig.build = { result: false, launch: null, opens: false }
    expect(await rig.controls.open()).toEqual({
      ok: false,
      reason: 'the project was not built for the simulator\nmain: undeclared X',
    })
    expect(rig.refs.agentDrivenRef.current).toBe(false)
  })

  it('reports a simulator that did not start, or started with no session', async () => {
    const rig = setUp('Sim')
    rig.build = { result: true, launch: null, opens: false }
    expect(await rig.controls.open()).toMatchObject({ ok: false, reason: expect.stringContaining('did not start') })
    rig.build = { result: true, launch: true, opens: false }
    expect(await rig.controls.open()).toMatchObject({ ok: false })
  })

  it('refuses to open while the editor is busy or the role may not debug', async () => {
    const rig = setUp('Sim')
    rig.busy = true
    expect(await rig.controls.open()).toMatchObject({ ok: false, reason: expect.stringContaining('already building') })
    rig.busy = false
    rig.store.getState().deviceActions.setRuntimeAccountRole('operator')
    expect(await rig.controls.open()).toMatchObject({ ok: false, reason: expect.stringContaining('operator') })
    expect(rig.events).toEqual([])
  })

  it('opens a device session through the Debugger button', async () => {
    const rig = setUp('Runtime')
    expect(await rig.controls.open()).toEqual({ ok: true })
    expect(rig.events).toEqual(['debugger button agent=true'])
    expect(rig.refs.agentDrivenRef.current).toBe(false)
  })

  it('reports a device session that did not start', async () => {
    const rig = setUp('Runtime')
    rig.deviceOpens = false
    expect(await rig.controls.open()).toMatchObject({
      ok: false,
      reason: expect.stringContaining('the connection failed or the user cancelled it'),
    })
  })

  it('closes again a simulator session that comes up after the open was cancelled', async () => {
    const rig = setUp('Sim')
    const controller = new AbortController()
    const opening = rig.controls.open(controller.signal)
    controller.abort()
    expect(await opening).toMatchObject({ ok: false, reason: expect.stringContaining('cancelled') })
    expect(rig.events).toEqual(['build agent=true attach=true', 'stop simulator'])
    expect(isOpen(rig)).toBe(false)
    expect(rig.simulatorRunning).toBe(false)
  })

  it('closes again a device session that comes up after the open was cancelled', async () => {
    const rig = setUp('Runtime')
    const controller = new AbortController()
    const opening = rig.controls.open(controller.signal)
    controller.abort()
    expect(await opening).toMatchObject({ ok: false, reason: expect.stringContaining('cancelled') })
    expect(rig.events).toEqual(['debugger button agent=true', 'stop session'])
    expect(isOpen(rig)).toBe(false)
  })

  it('starts nothing when the open is cancelled before it begins', async () => {
    const rig = setUp('Sim')
    const controller = new AbortController()
    controller.abort()
    expect(await rig.controls.open(controller.signal)).toMatchObject({ ok: false })
    expect(rig.events).toEqual([])
  })

  it('closes the simulator with its session, and a device session alone', async () => {
    const simulator = setUp('Sim')
    await simulator.controls.open()
    simulator.events.length = 0
    expect(await simulator.controls.close()).toEqual({ ok: true })
    expect(simulator.events).toEqual(['stop simulator'])
    expect(await simulator.controls.close()).toEqual({ ok: true })
    expect(simulator.events).toEqual(['stop simulator'])
    simulator.unmount()

    const device = setUp('Runtime')
    await device.controls.open()
    device.events.length = 0
    expect(await device.controls.close()).toEqual({ ok: true })
    expect(device.events).toEqual(['stop session'])
  })

  it('runs and stops the PLC of a connected device, and records the state it reports', async () => {
    const rig = setUp('Runtime')
    expect(await rig.controls.setPlcState('STOPPED')).toEqual({ ok: false, reason: 'the target is not connected' })
    rig.store.getState().deviceActions.setDeviceConnectionStatus('connected')
    expect(await rig.controls.setPlcState('STOPPED')).toEqual({ ok: true })
    expect(rig.store.getState().runtimeConnection.plcStatus).toBe('STOPPED')
    rig.plc = { success: true, state: 1 }
    expect(await rig.controls.setPlcState('RUNNING')).toEqual({ ok: true })
    expect(rig.store.getState().runtimeConnection.plcStatus).toBe('RUNNING')
    expect(rig.events).toEqual(['plc STOPPED', 'plc RUNNING'])
  })

  it('reports why the PLC state did not change', async () => {
    const rig = setUp('Runtime')
    rig.store.getState().deviceActions.setDeviceConnectionStatus('connected')
    rig.plc = { success: false, error: 'busy' }
    expect(await rig.controls.setPlcState('RUNNING')).toEqual({ ok: false, reason: 'busy' })
    rig.plc = { success: false, unsupported: true }
    expect(await rig.controls.setPlcState('RUNNING')).toMatchObject({ reason: expect.stringContaining('firmware') })
    rig.plc = { success: false, refusedBySwitch: true }
    expect(await rig.controls.setPlcState('RUNNING')).toMatchObject({ reason: expect.stringContaining('mode switch') })
    rig.plc = undefined
    expect(await rig.controls.setPlcState('RUNNING')).toEqual({ ok: false, reason: 'link lost' })
    rig.store.getState().deviceActions.setRuntimeAccountRole('operator')
    expect(await rig.controls.setPlcState('RUNNING')).toMatchObject({ reason: expect.stringContaining('operator') })
  })

  it('has no run and stop on the simulator or on a target without it', async () => {
    const simulator = setUp('Sim')
    expect(await simulator.controls.setPlcState('STOPPED')).toMatchObject({ ok: false })
    simulator.unmount()
    const uno = setUp('Uno')
    expect(uno.controls.target().plcStateControl).toBe(false)
    expect(await uno.controls.setPlcState('STOPPED')).toMatchObject({ ok: false })
    expect(uno.events).toEqual([])
  })

  it('reads, forces and releases through the debugger port, marking the force in the session', async () => {
    const rig = setUp('Sim')
    expect(await rig.controls.readVariables([3, 4])).toEqual({ success: true, data: [1] })
    expect(await rig.controls.force({ key: 'main:Start', index: 3, type: 'BOOL' }, new Uint8Array([1]), true)).toBe(
      true,
    )
    expect([...rig.store.getState().workspace.debugForcedVariables]).toEqual([['main:Start', true]])
    expect(await rig.controls.release({ key: 'main:Start', index: 3 })).toBe(true)
    expect(rig.store.getState().workspace.debugForcedVariables.size).toBe(0)
    expect(rig.events).toEqual(['read 3,4', 'force 3', 'release 3'])
  })
})
