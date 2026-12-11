import type { OpenPLCStore } from '@root/frontend/store'
import { createStoreWrapper, createTestStore } from '@root/frontend/store/testing'
import { createTestPackagesPort } from '@root/frontend/store/testing-packages'
import type { DevicePort } from '@root/middleware/shared/ports/device-port'
import type { OrchestratorInfo, OrchestratorPort } from '@root/middleware/shared/ports/orchestrator-port'
import type { PackagePort } from '@root/middleware/shared/ports/package-port'
import { WEB_CAPABILITIES } from '@root/middleware/shared/ports/platform-capabilities'
import type { RuntimePort } from '@root/middleware/shared/ports/runtime-port'
import type { BoardInfo } from '@root/middleware/shared/ports/types'
import type { VppTargetLoadState } from '@root/middleware/shared/ports/vpp-target-mechanisms'
import type { PlatformPorts } from '@root/middleware/shared/providers/types'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

import { TargetSettings } from '../target-settings'

function stubPort<T extends object>(overrides: Partial<NoInfer<T>> = {}): T {
  return new Proxy(overrides as T, {
    get(target, prop, receiver) {
      if (prop in target) return Reflect.get(target, prop, receiver)
      return typeof prop === 'string' ? () => undefined : undefined
    },
  })
}

const VPP = { packageId: 'com.acme.backplane', version: '1.0.0', contentHash: 'sha256:x' }

const THIS_DEVICE: OrchestratorInfo[] = [
  {
    id: 'node-1',
    agentId: 'agent-1',
    name: 'This device',
    description: '',
    devices: [
      { id: 'vplc-main', name: 'Main vPLC', status: 'running', active: true, backplaneAccess: true, vpp: VPP },
      { id: 'vplc-plain', name: 'Line 2 vPLC', status: 'running', active: true, backplaneAccess: false, vpp: null },
      { id: 'vplc-off', name: 'Spare vPLC', status: 'stopped', active: false, vpp: null },
    ],
  },
]

const VENDOR_BOARD_NAME = 'Acme SLM-RP4'

const BOARDS = new Map<string, BoardInfo>([
  [
    'OpenPLC Simulator',
    { compiler: 'simulator', core: '', preview: 'simulator.png', previewDark: 'simulator-dark.png', specs: {} },
  ],
  ['OpenPLC Runtime v4', { compiler: 'openplc-compiler', core: '', preview: 'runtime-v4.png', specs: {} }],
  [
    VENDOR_BOARD_NAME,
    {
      compiler: 'openplc-compiler',
      core: '',
      preview: 'assets/board.png',
      specs: {},
      vpp: {
        packageId: VPP.packageId,
        vendor: 'Acme',
        deviceId: 'slm-rp4',
        packagePath: '/packages/com.acme.backplane',
        screens: {},
        moduleSystem: null,
      },
    },
  ],
])

let store: OpenPLCStore

function renderScreen(
  options: {
    listOrchestrators?: OrchestratorPort['listOrchestrators']
    vendorBoards?: string[]
    loadState?: VppTargetLoadState
  } = {},
) {
  store.getState().deviceActions.setAvailableOptions({ availableBoards: BOARDS })
  const getUsersInfo = jest.fn(() => Promise.resolve({ hasUsers: true, runtimeVersion: '4.1.0' }))
  const getPreviewImage = jest.fn((name: string) => Promise.resolve(`url:${name}`))
  const clearCredentials = jest.fn(() => Promise.resolve({ success: true }))
  const testPackages = createTestPackagesPort(options.loadState ?? { status: 'idle' })
  const packages = stubPort<PackagePort>({
    ...testPackages.port,
    listTargetBoards: () => Promise.resolve(options.vendorBoards ?? []),
  })
  const ports: PlatformPorts = {
    compiler: stubPort(),
    runtime: stubPort<RuntimePort>({ getUsersInfo, clearCredentials, setDeviceContext: () => undefined }),
    debugger: stubPort(),
    simulator: stubPort(),
    project: stubPort(),
    device: stubPort<DevicePort>({ getPreviewImage }),
    orchestrator: stubPort<OrchestratorPort>({
      listOrchestrators: options.listOrchestrators ?? (() => Promise.resolve(THIS_DEVICE)),
    }),
    system: stubPort(),
    window: stubPort(),
    accelerator: stubPort(),
    theme: stubPort(),
    versionControl: stubPort(),
    navigation: stubPort(),
    library: stubPort(),
    packages,
    capabilities: { ...WEB_CAPABILITIES, hasLocalVplcTargets: true },
  }
  render(<TargetSettings />, { wrapper: createStoreWrapper(store, ports) })
  return { getUsersInfo, getPreviewImage, clearCredentials, pushLoadState: testPackages.push }
}

const option = (id: string) => screen.findByTestId(`target-option-${id}`)
const deviceBoard = () => store.getState().deviceDefinitions.configuration.deviceBoard
const picture = () => screen.getByTestId('target-picture')

describe('Target Settings', () => {
  beforeEach(() => {
    store = createTestStore()
  })

  afterEach(() => {
    cleanup()
  })

  describe('target list', () => {
    it('is headed Target Settings and lists the simulator first, then the vPLCs, with no orchestrator level', async () => {
      renderScreen()
      await option('vplc-main')

      expect(screen.getByRole('heading', { name: 'Target Settings' })).toBeTruthy()
      const names = screen.getAllByTestId(/^target-option-/).map((node) => node.getAttribute('data-testid'))
      expect(names).toEqual([
        'target-option-simulator',
        'target-option-vplc-main',
        'target-option-vplc-plain',
        'target-option-vplc-off',
      ])
      expect(screen.queryByText('This device')).toBeNull()
    })

    it('has the simulator selected on a new project, with no vPLC targeted', async () => {
      renderScreen()

      expect((await option('simulator')).getAttribute('aria-pressed')).toBe('true')
      expect((await option('vplc-main')).getAttribute('aria-pressed')).toBe('false')
      expect(store.getState().runtimeConnection.selectedDevice).toBeNull()
      expect(screen.queryByText('Connect')).toBeNull()
    })

    it('shows an inactive vPLC that cannot be selected', async () => {
      renderScreen()
      const inactive = await option('vplc-off')

      fireEvent.click(inactive)

      expect(inactive.hasAttribute('disabled')).toBe(true)
      expect(store.getState().runtimeConnection.selectedDevice).toBeNull()
    })

    it('shows an error in place of the vPLCs when the listing fails, keeping the simulator', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => undefined)
      renderScreen({ listOrchestrators: () => Promise.reject(new Error('offline')) })

      expect(await screen.findByTestId('target-listing-error')).toBeTruthy()
      expect(screen.getByTestId('target-option-simulator')).toBeTruthy()
    })

    it('shows a target restored from the project as selected', async () => {
      store.getState().deviceActions.setSelectedDevice({
        orchestratorId: 'node-1',
        orchestratorAgentId: 'agent-1',
        deviceId: 'vplc-plain',
        deviceName: 'Line 2 vPLC',
      })
      renderScreen()

      expect((await option('vplc-plain')).getAttribute('aria-pressed')).toBe('true')
      expect(screen.getByTestId('target-option-simulator').getAttribute('aria-pressed')).toBe('false')
      await waitFor(() => expect(deviceBoard()).toBe('OpenPLC Runtime v4'))
    })
  })

  describe('selecting a target', () => {
    it('targets a vPLC with its package binding and records it on the project, without signing in', async () => {
      const { getUsersInfo } = renderScreen()

      fireEvent.click(await option('vplc-main'))

      const state = store.getState()
      expect(state.runtimeConnection.selectedDevice).toMatchObject({
        deviceId: 'vplc-main',
        backplaneAccess: true,
        vpp: VPP,
      })
      expect(state.deviceDefinitions.configuration.targetDevice).toEqual({
        orchestratorId: 'node-1',
        deviceId: 'vplc-main',
        deviceName: 'Main vPLC',
      })
      expect(state.runtimeConnection.connectionStatus).toBe('disconnected')
      expect(getUsersInfo).not.toHaveBeenCalled()
      expect(state.modals['runtime-login']?.open ?? false).toBe(false)
    })

    it('builds a vPLC without a package for the runtime board', async () => {
      renderScreen()

      fireEvent.click(await option('vplc-plain'))

      expect(deviceBoard()).toBe('OpenPLC Runtime v4')
    })

    it("selects the package's board once it is the only one the package offers", async () => {
      renderScreen({ vendorBoards: [VENDOR_BOARD_NAME] })

      fireEvent.click(await option('vplc-main'))

      await waitFor(() => expect(deviceBoard()).toBe(VENDOR_BOARD_NAME))
    })

    it('offers no board choice and says the device is missing when the host names none of several', async () => {
      renderScreen({ vendorBoards: [VENDOR_BOARD_NAME, 'Acme SLM-RP5'] })
      fireEvent.click(await option('vplc-main'))

      const notice = await screen.findByTestId('vendor-device-missing')
      expect(notice.textContent).toContain('does not say which device of its vendor package it is')
      expect(screen.queryByRole('combobox')).toBeNull()
      expect(deviceBoard()).toBe('OpenPLC Runtime v4')
    })

    it('shows no device notice once the board is settled', async () => {
      renderScreen({ vendorBoards: [VENDOR_BOARD_NAME] })
      fireEvent.click(await option('vplc-main'))

      await waitFor(() => expect(deviceBoard()).toBe(VENDOR_BOARD_NAME))
      expect(screen.queryByTestId('vendor-device-missing')).toBeNull()
    })

    it('returns to the simulator with no vPLC targeted', async () => {
      renderScreen()
      fireEvent.click(await option('vplc-plain'))

      fireEvent.click(screen.getByTestId('target-option-simulator'))

      await waitFor(() => expect(deviceBoard()).toBe('OpenPLC Simulator'))
      expect(store.getState().runtimeConnection.selectedDevice).toBeNull()
      expect(store.getState().deviceDefinitions.configuration.targetDevice).toBeUndefined()
    })
  })

  describe('leaving a vendor vPLC while its package is still listed', () => {
    it('keeps the simulator board', async () => {
      renderScreen({ vendorBoards: [VENDOR_BOARD_NAME] })
      fireEvent.click(await option('vplc-main'))
      await waitFor(() => expect(deviceBoard()).toBe(VENDOR_BOARD_NAME))

      fireEvent.click(screen.getByTestId('target-option-simulator'))
      await act(async () => {})

      expect(deviceBoard()).toBe('OpenPLC Simulator')
      expect(store.getState().runtimeConnection.selectedDevice).toBeNull()
    })

    it('keeps the runtime board of a vPLC without a package', async () => {
      renderScreen({ vendorBoards: [VENDOR_BOARD_NAME] })
      fireEvent.click(await option('vplc-main'))
      await waitFor(() => expect(deviceBoard()).toBe(VENDOR_BOARD_NAME))

      fireEvent.click(screen.getByTestId('target-option-vplc-plain'))
      await act(async () => {})

      expect(deviceBoard()).toBe('OpenPLC Runtime v4')
    })
  })

  describe('connect', () => {
    it('opens the runtime sign-in from the connect control', async () => {
      const { getUsersInfo } = renderScreen()
      fireEvent.click(await option('vplc-plain'))

      fireEvent.click(screen.getByText('Connect'))

      await waitFor(() => expect(store.getState().modals['runtime-login']?.open).toBe(true))
      expect(getUsersInfo).toHaveBeenCalledTimes(1)
    })

    it('shows the licence status beside the connect control only when connected', async () => {
      renderScreen()
      fireEvent.click(await option('vplc-plain'))
      act(() => store.getState().deviceActions.setRuntimeCommercialLicenseStatus('unlicensed'))
      expect(screen.queryByLabelText('Runtime license status')).toBeNull()

      act(() => {
        const { deviceActions } = store.getState()
        deviceActions.setRuntimeJwtToken('token')
        deviceActions.setRuntimeConnectionStatus('connected')
      })

      const status = await screen.findByLabelText('Runtime license status')
      expect(document.querySelector('#target-connect-button-container')?.contains(status)).toBe(true)
    })

    it('keeps the target and the board after a disconnect', async () => {
      const { clearCredentials } = renderScreen()
      fireEvent.click(await option('vplc-plain'))
      act(() => {
        const { deviceActions } = store.getState()
        deviceActions.setRuntimeJwtToken('token')
        deviceActions.setRuntimeConnectionStatus('connected')
      })

      fireEvent.click(await screen.findByText('Disconnect'))

      await waitFor(() => expect(clearCredentials).toHaveBeenCalled())
      const state = store.getState()
      expect(state.runtimeConnection.connectionStatus).toBe('disconnected')
      expect(state.runtimeConnection.selectedDevice?.deviceId).toBe('vplc-plain')
      expect(deviceBoard()).toBe('OpenPLC Runtime v4')
    })

    it('asks before leaving the connected vPLC for another one', async () => {
      renderScreen()
      fireEvent.click(await option('vplc-plain'))
      act(() => {
        const { deviceActions } = store.getState()
        deviceActions.setRuntimeJwtToken('token')
        deviceActions.setRuntimeConnectionStatus('connected')
      })

      fireEvent.click(screen.getByTestId('target-option-vplc-main'))

      expect(await screen.findByText('Disconnect and Switch')).toBeTruthy()
      expect(store.getState().runtimeConnection.selectedDevice?.deviceId).toBe('vplc-plain')

      fireEvent.click(screen.getByText('Disconnect and Switch'))

      await waitFor(() => expect(store.getState().runtimeConnection.selectedDevice?.deviceId).toBe('vplc-main'))
      expect(store.getState().runtimeConnection.connectionStatus).toBe('disconnected')
    })

    it('asks before leaving the connected vPLC for the simulator, then disconnects and switches', async () => {
      const { clearCredentials } = renderScreen()
      fireEvent.click(await option('vplc-plain'))
      act(() => {
        const { deviceActions } = store.getState()
        deviceActions.setRuntimeJwtToken('token')
        deviceActions.setRuntimeConnectionStatus('connected')
      })

      fireEvent.click(screen.getByTestId('target-option-simulator'))

      expect(await screen.findByText('Disconnect and Switch')).toBeTruthy()
      expect(store.getState().runtimeConnection.selectedDevice?.deviceId).toBe('vplc-plain')
      expect(store.getState().runtimeConnection.connectionStatus).toBe('connected')

      fireEvent.click(screen.getByText('Disconnect and Switch'))

      await waitFor(() => expect(deviceBoard()).toBe('OpenPLC Simulator'))
      expect(clearCredentials).toHaveBeenCalled()
      expect(store.getState().runtimeConnection.selectedDevice).toBeNull()
      expect(store.getState().runtimeConnection.connectionStatus).toBe('disconnected')
    })

    it('keeps the connected vPLC when the switch to the simulator is cancelled', async () => {
      renderScreen()
      fireEvent.click(await option('vplc-plain'))
      act(() => {
        const { deviceActions } = store.getState()
        deviceActions.setRuntimeJwtToken('token')
        deviceActions.setRuntimeConnectionStatus('connected')
      })

      fireEvent.click(screen.getByTestId('target-option-simulator'))
      fireEvent.click(await screen.findByText('Cancel'))

      expect(store.getState().runtimeConnection.selectedDevice?.deviceId).toBe('vplc-plain')
      expect(store.getState().runtimeConnection.connectionStatus).toBe('connected')
      expect(deviceBoard()).toBe('OpenPLC Runtime v4')
    })
  })

  describe('picture', () => {
    it("shows the simulator's picture and name", async () => {
      renderScreen()

      await waitFor(() => expect(picture().getAttribute('src')).toBe('url:simulator.png'))
      expect(screen.getByText('OpenPLC Simulator', { selector: '#target-preview-container span' })).toBeTruthy()
    })

    it('shows the plain vPLC picture for a vPLC without a package', async () => {
      renderScreen()
      fireEvent.click(await option('vplc-plain'))

      await waitFor(() => expect(picture().getAttribute('src')).toBe('url:vplc.png'))
      expect(screen.getByText('Line 2 vPLC', { selector: '#target-preview-container span' })).toBeTruthy()
    })

    it("shows the vendor board's picture from its package", async () => {
      const { getPreviewImage } = renderScreen({ vendorBoards: [VENDOR_BOARD_NAME] })
      fireEvent.click(await option('vplc-main'))

      await waitFor(() => expect(picture().getAttribute('src')).toBe('url:assets/board.png'))
      expect(getPreviewImage).toHaveBeenCalledWith('assets/board.png', '/packages/com.acme.backplane')
    })

    it('shows the dark picture in the dark theme', async () => {
      store.getState().workspaceActions.switchAppTheme()
      renderScreen()
      fireEvent.click(await option('vplc-plain'))

      await waitFor(() => expect(picture().getAttribute('src')).toBe('url:vplc-dark.png'))
    })

    it('shows a loading status in place of the picture while the package loads', async () => {
      const { pushLoadState } = renderScreen()
      fireEvent.click(await option('vplc-main'))

      act(() => pushLoadState({ status: 'downloading', loaded: 10, total: 100 }))

      expect(await screen.findByTestId('target-picture-loading')).toBeTruthy()
      expect(screen.queryByTestId('target-picture')).toBeNull()
      expect(screen.getByTestId('vendor-package-loading')).toBeTruthy()
    })
  })
})
