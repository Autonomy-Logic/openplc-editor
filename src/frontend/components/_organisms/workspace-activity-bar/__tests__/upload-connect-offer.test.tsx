import type { OpenPLCStore } from '@root/frontend/store'
import type { SelectedDevice } from '@root/frontend/store/slices/device/types'
import { createStoreWrapper, createTestPorts, createTestStore } from '@root/frontend/store/testing'
import { createTestPackagesPort } from '@root/frontend/store/testing-packages'
import type { CompilerPort } from '@root/middleware/shared/ports/compiler-port'
import { EDITOR_CAPABILITIES, WEB_CAPABILITIES } from '@root/middleware/shared/ports/platform-capabilities'
import type { RuntimeUserRole } from '@root/middleware/shared/ports/runtime-port'
import type { BoardInfo } from '@root/middleware/shared/ports/types'
import { provisioningMessage } from '@root/frontend/utils/runtime-provisioning-messages'
import type { PlatformPorts } from '@root/middleware/shared/providers/types'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

import { DefaultWorkspaceActivityBar } from '../default'

const RUNTIME_BOARD_NAME = 'OpenPLC Runtime v4'
const RUNTIME_BOARD: BoardInfo = { compiler: 'openplc-compiler', core: 'openplc', preview: 'generic.png', specs: {} }

const VPLC: SelectedDevice = {
  orchestratorId: 'node-1',
  orchestratorAgentId: 'agent-1',
  deviceId: 'vplc-1',
  deviceName: 'Main vPLC',
}

type Target = { selectedDevice?: SelectedDevice; runtimeIpAddress?: string }

const compileProgram = jest.fn<ReturnType<CompilerPort['compileProgram']>, Parameters<CompilerPort['compileProgram']>>(
  () => Promise.resolve({ success: true }),
)
const getUsersInfo = jest.fn(() => Promise.resolve({ hasUsers: true, runtimeVersion: '4.1.0' }))
const whoAmI = jest.fn()
const setDeviceContext = jest.fn()

let store: OpenPLCStore

function renderBar(target: Target, capabilities: PlatformPorts['capabilities'], connected = false) {
  const { deviceActions, workspaceActions, consoleActions } = store.getState()
  deviceActions.setAvailableOptions({ availableBoards: new Map([[RUNTIME_BOARD_NAME, RUNTIME_BOARD]]) })
  deviceActions.setDeviceBoard(RUNTIME_BOARD_NAME)
  if (target.selectedDevice) deviceActions.setSelectedDevice(target.selectedDevice)
  if (target.runtimeIpAddress) deviceActions.setRuntimeIpAddress(target.runtimeIpAddress)
  if (connected) {
    deviceActions.setRuntimeJwtToken('tok-before')
    deviceActions.setRuntimeConnectionStatus('connected')
  }
  workspaceActions.setCanEdit(false)
  consoleActions.clearLogs()
  render(<DefaultWorkspaceActivityBar />, {
    wrapper: createStoreWrapper(
      store,
      createTestPorts({
        capabilities,
        compiler: { compileProgram },
        runtime: { getUsersInfo, whoAmI, setDeviceContext },
        packages: createTestPackagesPort({ status: 'idle' }).port,
      }),
    ),
  })
}

function uploadRow(label = 'Build and upload') {
  fireEvent.click(screen.getByRole('button', { name: 'Build options' }))
  const row = screen.getByText(label).closest('button')
  if (!row) throw new Error(`build option "${label}" rendered without a button`)
  return row
}

const signInOpened = () => waitFor(() => expect(store.getState().modals['runtime-login']?.open).toBe(true))

/** What the sign-in dialog does on success. */
function signIn(role: RuntimeUserRole = 'engineer') {
  whoAmI.mockResolvedValue({ success: true, user: { username: 'user', role } })
  act(() => {
    const { deviceActions } = store.getState()
    deviceActions.setRuntimeJwtToken('tok-after')
    deviceActions.setRuntimeConnectionStatus('connected')
  })
}

const loggedMessages = () => store.getState().logs.map((entry) => entry.message)

describe('upload offers the connect', () => {
  beforeEach(() => {
    compileProgram.mockClear()
    getUsersInfo.mockClear()
    whoAmI.mockReset()
    setDeviceContext.mockClear()
    store = createTestStore()
  })

  afterEach(() => {
    cleanup()
  })

  it.each<[string, Target, PlatformPorts['capabilities']]>([
    ['a selected vPLC', { selectedDevice: VPLC }, { ...WEB_CAPABILITIES, hasLocalVplcTargets: true }],
    ['a runtime address on the desktop', { runtimeIpAddress: '10.0.0.5' }, EDITOR_CAPABILITIES],
  ])('opens the sign-in and uploads once after it, for %s', async (_name, target, capabilities) => {
    renderBar(target, capabilities)

    fireEvent.click(uploadRow())
    await signInOpened()
    expect(compileProgram).not.toHaveBeenCalled()
    signIn()

    await waitFor(() => expect(compileProgram).toHaveBeenCalledTimes(1))
    expect(compileProgram.mock.calls[0][0]).toMatchObject({
      compileOnly: false,
      cleanBuild: false,
      runtimeJwtToken: 'tok-after',
    })
    await act(async () => {})
    expect(compileProgram).toHaveBeenCalledTimes(1)
  })

  it('points the runtime at the selected vPLC before signing in', async () => {
    renderBar({ selectedDevice: VPLC }, { ...WEB_CAPABILITIES, hasLocalVplcTargets: true })

    fireEvent.click(uploadRow())
    await signInOpened()

    expect(setDeviceContext).toHaveBeenCalledWith({ agentId: 'agent-1', deviceId: 'vplc-1' })
  })

  it('runs a clean build after the connect when the clean upload was chosen', async () => {
    renderBar({ selectedDevice: VPLC }, WEB_CAPABILITIES)

    fireEvent.click(uploadRow('Clean build and upload'))
    await signInOpened()
    signIn()

    await waitFor(() => expect(compileProgram).toHaveBeenCalledTimes(1))
    expect(compileProgram.mock.calls[0][0]).toMatchObject({ compileOnly: false, cleanBuild: true })
  })

  it('uploads nothing when the sign-in is cancelled', async () => {
    renderBar({ selectedDevice: VPLC }, WEB_CAPABILITIES)

    fireEvent.click(uploadRow())
    await signInOpened()
    act(() => store.getState().deviceActions.setRuntimeConnectionStatus('disconnected'))

    await waitFor(() => expect(loggedMessages()).toContain('Upload cancelled.'))
    expect(compileProgram).not.toHaveBeenCalled()
  })

  it('uploads nothing and says why when the connect ends in the runtime install', async () => {
    const host = '10.0.0.5'
    const provisioning = store.getState().runtimeProvisioningActions
    provisioning.showOffer(host, 22)
    provisioning.setDialogVisible(false)
    renderBar({ runtimeIpAddress: host }, EDITOR_CAPABILITIES)

    fireEvent.click(uploadRow())

    await waitFor(() => expect(loggedMessages()).toContain(provisioningMessage('upload-request-ended', { host }).body))
    expect(store.getState().runtimeProvisioning.dialogVisible).toBe(true)
    expect(getUsersInfo).not.toHaveBeenCalled()
    expect(compileProgram).not.toHaveBeenCalled()
  })

  it('uploads nothing when the account signed in may not upload', async () => {
    renderBar({ selectedDevice: VPLC }, WEB_CAPABILITIES)

    fireEvent.click(uploadRow())
    await signInOpened()
    signIn('operator')

    await waitFor(() =>
      expect(loggedMessages().some((message) => message.includes("can't upload programs"))).toBe(true),
    )
    expect(compileProgram).not.toHaveBeenCalled()
  })

  it('uploads directly when already connected', async () => {
    renderBar({ selectedDevice: VPLC }, WEB_CAPABILITIES, true)

    fireEvent.click(uploadRow())

    await waitFor(() => expect(compileProgram).toHaveBeenCalledTimes(1))
    expect(getUsersInfo).not.toHaveBeenCalled()
    expect(store.getState().modals['runtime-login']?.open ?? false).toBe(false)
  })

  it.each<[string, PlatformPorts['capabilities']]>([
    ['no vPLC is selected', WEB_CAPABILITIES],
    ['no runtime address is set', EDITOR_CAPABILITIES],
  ])('keeps the upload unavailable when %s', async (_name, capabilities) => {
    renderBar({}, capabilities)

    const row = uploadRow()

    expect(row).toHaveProperty('disabled', true)
    const wrapper = row.parentElement
    if (!wrapper) throw new Error('no tooltip trigger for Build and upload')
    fireEvent.pointerMove(wrapper)
    const tooltip = await screen.findByRole('tooltip', {}, { timeout: 3000 })
    expect(tooltip.textContent).toContain('must be connected to the device to upload')
  })
})
