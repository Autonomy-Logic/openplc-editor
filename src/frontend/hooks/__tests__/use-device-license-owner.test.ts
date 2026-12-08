import type { DeviceLicenseReport, DevicePort } from '@root/middleware/shared/ports/device-port'
import { EDITOR_CAPABILITIES } from '@root/middleware/shared/ports/platform-capabilities'
import type { BoardInfo } from '@root/middleware/shared/ports/types'
import { act, renderHook } from '@testing-library/react'

jest.mock('@root/middleware/shared/utils/licensing', () => ({
  resolveLicensingTarget: () => ({ licensable: true, packageId: 'com.acme.runtime-board' }),
  DEMO_MODE_NOTICE: 'demo mode',
}))

import type { OpenPLCStore } from '../../store'
import { createStoreWrapper, createTestPorts, createTestStore } from '../../store/testing'
import { useDeviceLicenseOwner } from '../use-device-license-owner'

const BOARD_NAME = 'Acme Runtime Board'
const BOARD: BoardInfo = { compiler: 'openplc-compiler', core: 'openplc', preview: 'generic.png', specs: {} }
const UNLICENSED: DeviceLicenseReport = {
  deviceId: '659a3520540f803625ddc34081e893d3',
  outcome: { state: 'unlicensed', entitlementChecked: true },
}

const refreshLicense = jest.fn<ReturnType<NonNullable<DevicePort['refreshLicense']>>, []>()

const readLicense = jest.fn(() => Promise.resolve(UNLICENSED))

let store: OpenPLCStore

function mountOwner() {
  const { deviceActions } = store.getState()
  deviceActions.setAvailableOptions({ availableBoards: new Map([[BOARD_NAME, BOARD]]) })
  deviceActions.setDeviceBoard(BOARD_NAME)
  return renderHook(() => useDeviceLicenseOwner(), {
    wrapper: createStoreWrapper(
      store,
      createTestPorts({
        capabilities: EDITOR_CAPABILITIES,
        device: { refreshLicense, readLicense },
        system: { getEdgeFrontendUrl: () => 'https://edge.example.com' },
      }),
    ),
  })
}

async function connect() {
  await act(async () => {
    const { deviceActions } = store.getState()
    deviceActions.setRuntimeConnectionStatus('connected')
    deviceActions.setDeviceConnectionStatus('connected')
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

describe('useDeviceLicenseOwner', () => {
  beforeEach(() => {
    refreshLicense.mockReset()
    refreshLicense.mockResolvedValue(UNLICENSED)
    store = createTestStore()
  })

  it('settles the licence and shows its outcome after a connect, with no screen open', async () => {
    mountOwner()
    expect(refreshLicense).not.toHaveBeenCalled()

    await connect()

    expect(refreshLicense).toHaveBeenCalledTimes(1)
    expect(store.getState().deviceLicense.report).toEqual(UNLICENSED)
    expect(store.getState().modals['debugger-message']?.open).toBe(true)
  })

  it('waits for the message dialog on screen before showing its outcome', async () => {
    const answered = jest.fn()
    store.getState().modalActions.openModal('debugger-message', {
      type: 'warning',
      title: 'Earlier notice',
      message: 'still waiting for its answer',
      buttons: ['OK'],
      onResponse: answered,
    })
    mountOwner()

    await connect()

    expect(store.getState().modals['debugger-message']?.data).toMatchObject({ title: 'Earlier notice' })

    await act(async () => {
      store.getState().modalActions.closeModal()
    })

    expect(store.getState().modals['debugger-message']?.open).toBe(true)
    expect(store.getState().modals['debugger-message']?.data).toMatchObject({ title: 'No License for This Device' })
  })

  it('drops an outcome still waiting when the connection ends', async () => {
    store.getState().modalActions.openModal('debugger-message', {
      type: 'warning',
      title: 'Earlier notice',
      message: 'still waiting for its answer',
      buttons: ['OK'],
      onResponse: () => undefined,
    })
    mountOwner()
    await connect()

    await act(async () => {
      store.getState().deviceActions.setRuntimeConnectionStatus('disconnected')
    })
    await act(async () => {
      store.getState().modalActions.closeModal()
    })

    expect(store.getState().modals['debugger-message']?.open).toBe(false)
  })

  it('settles once per connection', async () => {
    const { rerender } = mountOwner()
    await connect()

    rerender()
    await act(async () => {})

    expect(refreshLicense).toHaveBeenCalledTimes(1)
  })

  it('settles again after a reconnect', async () => {
    mountOwner()
    await connect()
    await act(async () => {
      store.getState().deviceActions.setRuntimeConnectionStatus('disconnected')
      await Promise.resolve()
    })

    await connect()

    expect(refreshLicense).toHaveBeenCalledTimes(2)
  })
})
