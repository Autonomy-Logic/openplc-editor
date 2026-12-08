import type { DevicePort } from '@root/middleware/shared/ports/device-port'
import type { RuntimePort, UsersInfoResult } from '@root/middleware/shared/ports/runtime-port'

import type { OpenPLCStore } from '../../store'
import { createTestStore } from '../../store/testing'
import { connectRuntimeAndWait } from '../connect-runtime-and-wait'
import { isRuntimeTargetSelected } from '../runtime-target'

function stubPort<T extends object>(overrides: Partial<NoInfer<T>> = {}): T {
  return new Proxy(overrides as T, {
    get(target, prop, receiver) {
      if (prop in target) return Reflect.get(target, prop, receiver)
      return typeof prop === 'string' ? () => undefined : undefined
    },
  })
}

const VPLC = { orchestratorId: 'node-1', orchestratorAgentId: 'agent-1', deviceId: 'vplc-1', deviceName: 'Main vPLC' }

let store: OpenPLCStore

function portsAnswering(usersInfo: UsersInfoResult) {
  return {
    runtime: stubPort<RuntimePort>({ getUsersInfo: () => Promise.resolve(usersInfo) }),
    device: stubPort<DevicePort>(),
  }
}

const signInOpened = async () => {
  for (let i = 0; i < 20 && !store.getState().modals['runtime-login']?.open; i++) await Promise.resolve()
  expect(store.getState().modals['runtime-login']?.open).toBe(true)
}

describe('connectRuntimeAndWait', () => {
  beforeEach(() => {
    store = createTestStore()
    store.getState().deviceActions.setSelectedDevice(VPLC)
  })

  it('resolves connected once the sign-in connects', async () => {
    const result = connectRuntimeAndWait(store, portsAnswering({ hasUsers: true }))
    await signInOpened()

    store.getState().deviceActions.setRuntimeConnectionStatus('connected')

    await expect(result).resolves.toBe('connected')
  })

  it('resolves cancelled when the sign-in is closed', async () => {
    const result = connectRuntimeAndWait(store, portsAnswering({ hasUsers: true }))
    await signInOpened()

    store.getState().deviceActions.setRuntimeConnectionStatus('disconnected')

    await expect(result).resolves.toBe('cancelled')
  })

  it('resolves failed when the runtime does not answer', async () => {
    const result = connectRuntimeAndWait(store, portsAnswering({ hasUsers: false, error: 'timeout' }))

    await expect(result).resolves.toBe('failed')
  })

  it('resolves failed when no target is selected, opening no sign-in', async () => {
    store.getState().deviceActions.setSelectedDevice(null)

    await expect(connectRuntimeAndWait(store, portsAnswering({ hasUsers: true }))).resolves.toBe('failed')
    expect(store.getState().modals['runtime-login']?.open ?? false).toBe(false)
  })

  it('resolves connected at once when already connected', async () => {
    store.getState().deviceActions.setRuntimeConnectionStatus('connected')
    const getUsersInfo = jest.fn(() => Promise.resolve({ hasUsers: true }))
    const ports = { runtime: stubPort<RuntimePort>({ getUsersInfo }), device: stubPort<DevicePort>() }

    await expect(connectRuntimeAndWait(store, ports)).resolves.toBe('connected')
    expect(getUsersInfo).not.toHaveBeenCalled()
  })
})

describe('isRuntimeTargetSelected', () => {
  const state = (selectedDevice: object | null, runtimeIpAddress: string) => ({
    runtimeConnection: { selectedDevice },
    deviceDefinitions: { configuration: { runtimeIpAddress } },
  })

  it('takes a selected vPLC as a target', () => {
    expect(isRuntimeTargetSelected(state(VPLC, ''), true)).toBe(true)
  })

  it('takes a runtime address as a target where targets are not vPLCs', () => {
    expect(isRuntimeTargetSelected(state(null, '10.0.0.5'))).toBe(true)
  })

  it('leaves a runtime address out where targets are vPLCs', () => {
    expect(isRuntimeTargetSelected(state(null, '10.0.0.5'), true)).toBe(false)
  })

  it('has no target with neither', () => {
    expect(isRuntimeTargetSelected(state(null, ''))).toBe(false)
  })
})
