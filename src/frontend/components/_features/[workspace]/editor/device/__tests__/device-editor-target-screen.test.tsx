import type { OpenPLCStore } from '@root/frontend/store'
import { createStoreWrapper, createTestStore } from '@root/frontend/store/testing'
import type { OrchestratorPort } from '@root/middleware/shared/ports/orchestrator-port'
import {
  EDITOR_CAPABILITIES,
  type PlatformCapabilities,
  WEB_CAPABILITIES,
} from '@root/middleware/shared/ports/platform-capabilities'
import type { PlatformPorts } from '@root/middleware/shared/providers/types'
import { cleanup, render, screen } from '@testing-library/react'

import { DeviceEditor } from '../index'

function stubPort<T extends object>(overrides: Partial<NoInfer<T>> = {}): T {
  return new Proxy(overrides as T, {
    get(target, prop, receiver) {
      if (prop in target) return Reflect.get(target, prop, receiver)
      return typeof prop === 'string' ? () => undefined : undefined
    },
  })
}

let store: OpenPLCStore

function renderDeviceEditor(derivation: 'configuration' | 'orchestrators', capabilities: PlatformCapabilities) {
  store.getState().editorActions.setEditor({
    type: 'plc-device',
    meta: { name: derivation, derivation },
  })
  const ports: PlatformPorts = {
    compiler: stubPort(),
    runtime: stubPort(),
    debugger: stubPort(),
    simulator: stubPort(),
    project: stubPort(),
    device: stubPort({ getPreviewImage: () => Promise.resolve('') }),
    orchestrator: stubPort<OrchestratorPort>({ listOrchestrators: () => Promise.resolve([]) }),
    system: stubPort(),
    window: stubPort(),
    accelerator: stubPort(),
    theme: stubPort(),
    versionControl: stubPort(),
    navigation: stubPort(),
    library: stubPort(),
    capabilities,
  }
  render(<DeviceEditor />, { wrapper: createStoreWrapper(store, ports) })
}

describe('DeviceEditor target screen', () => {
  beforeEach(() => {
    store = createTestStore()
  })

  afterEach(() => {
    cleanup()
  })

  it('shows Target Settings on a build served by the device it programs', async () => {
    renderDeviceEditor('configuration', { ...WEB_CAPABILITIES, hasLocalVplcTargets: true })

    expect(await screen.findByRole('heading', { name: 'Target Settings' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Board Settings' })).toBeNull()
  })

  it('keeps Board Settings on the desktop', () => {
    renderDeviceEditor('configuration', EDITOR_CAPABILITIES)

    expect(screen.getByRole('heading', { name: 'Board Settings' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Target Settings' })).toBeNull()
  })

  it('keeps Edge Devices on a fleet build', async () => {
    renderDeviceEditor('orchestrators', WEB_CAPABILITIES)

    expect(await screen.findByRole('heading', { name: 'Edge Devices' })).toBeTruthy()
  })
})
