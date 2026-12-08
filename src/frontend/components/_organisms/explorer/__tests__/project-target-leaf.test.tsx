import type { OpenPLCStore } from '@root/frontend/store'
import { createStoreWrapper, createTestStore } from '@root/frontend/store/testing'
import {
  EDITOR_CAPABILITIES,
  type PlatformCapabilities,
  WEB_CAPABILITIES,
} from '@root/middleware/shared/ports/platform-capabilities'
import type { PlatformPorts } from '@root/middleware/shared/providers/types'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

import { Project } from '../project'

function stubPort<T extends object>(overrides: Partial<NoInfer<T>> = {}): T {
  return new Proxy(overrides as T, {
    get(target, prop, receiver) {
      if (prop in target) return Reflect.get(target, prop, receiver)
      return typeof prop === 'string' ? () => undefined : undefined
    },
  })
}

let store: OpenPLCStore

function renderExplorer(capabilities: PlatformCapabilities) {
  store = createTestStore()
  const ports: PlatformPorts = {
    compiler: stubPort(),
    runtime: stubPort(),
    debugger: stubPort(),
    simulator: stubPort(),
    project: stubPort(),
    device: stubPort(),
    orchestrator: stubPort(),
    system: stubPort(),
    window: stubPort(),
    accelerator: stubPort(),
    theme: stubPort(),
    versionControl: stubPort(),
    navigation: stubPort(),
    library: stubPort(),
    capabilities,
  }
  render(<Project />, { wrapper: createStoreWrapper(store, ports) })
  const branch = screen.queryByText('Device')
  if (branch && !screen.queryByText('Configuration') && !screen.queryByText('Edge Devices')) fireEvent.click(branch)
}

describe('Device branch target leaf', () => {
  afterEach(() => {
    cleanup()
  })

  it('shows Configuration and no Edge Devices on a build served by the device it programs', () => {
    renderExplorer({ ...WEB_CAPABILITIES, hasLocalVplcTargets: true })

    expect(screen.getByText('Configuration')).toBeTruthy()
    expect(screen.queryByText('Edge Devices')).toBeNull()
  })

  it('opens the Configuration tab on the device configuration editor', () => {
    renderExplorer({ ...WEB_CAPABILITIES, hasLocalVplcTargets: true })

    fireEvent.click(screen.getByText('Configuration'))

    const editor = store.getState().editor
    expect(editor.type).toBe('plc-device')
    expect(editor.type === 'plc-device' && editor.meta.derivation).toBe('configuration')
  })

  it('keeps Edge Devices and no Configuration on a fleet build', () => {
    renderExplorer(WEB_CAPABILITIES)

    expect(screen.getByText('Edge Devices')).toBeTruthy()
    expect(screen.queryByText('Configuration')).toBeNull()
  })

  it('keeps Configuration and no Edge Devices on the desktop', () => {
    renderExplorer(EDITOR_CAPABILITIES)

    expect(screen.getByText('Configuration')).toBeTruthy()
    expect(screen.queryByText('Edge Devices')).toBeNull()
  })
})
