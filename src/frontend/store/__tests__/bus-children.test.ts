import { createTestStore } from '@root/frontend/store/testing'
import type { ConfiguredProfinetDevice } from '@root/middleware/shared/ports/types'

const HEAD: ConfiguredProfinetDevice = {
  id: 'pn-1',
  name: 'Head1',
  gsdmlRef: { repositoryItemId: 'row-1', accessPointId: 'DAP 1' },
  vendorId: '0xf0a',
  deviceId: '0xb1',
  vendorName: 'Example Devices',
  accessPointName: 'Head module',
  accessPointIdentNumber: '0xa10',
  gsdmlFilename: 'device.xml',
}

/** A store with the bus `pn_bus`, its device `Head1` and that device's tab open. */
function busWithOpenDevice() {
  const store = createTestStore()
  const state = store.getState()
  expect(state.remoteDeviceActions.create({ name: 'pn_bus', protocol: 'profinet' })).toEqual({ ok: true })
  state.projectActions.updateProfinetConfig('pn_bus', { devices: [HEAD] })
  state.fileActions.addFile({ name: 'Head1', type: 'profinet-device', filePath: 'pn_bus' })
  state.tabsActions.updateTabs({
    name: 'Head1',
    elementType: { type: 'profinet-device', busName: 'pn_bus', deviceId: 'pn-1' },
  })
  state.editorActions.addModel({
    type: 'plc-profinet-device',
    meta: { name: 'Head1', busName: 'pn_bus', deviceId: 'pn-1' },
  })
  return store
}

describe('devices of a bus follow renames and copies', () => {
  it('keeps a renamed device saved through its bus', () => {
    const store = busWithOpenDevice()
    expect(store.getState().profinetDeviceActions.rename('pn_bus', 'pn-1', 'Head2')).toEqual({ ok: true })
    expect(store.getState().files['Head2']).toMatchObject({ type: 'profinet-device', filePath: 'pn_bus' })
    expect(store.getState().files['Head1']).toBeUndefined()
  })

  it('moves the devices of a renamed bus to its new name', () => {
    const store = busWithOpenDevice()
    expect(store.getState().remoteDeviceActions.rename('pn_bus', 'line_bus')).toEqual({ ok: true })
    const state = store.getState()
    expect(state.files['Head1'].filePath).toBe('line_bus')
    expect(state.tabs.find((tab) => tab.name === 'Head1')?.elementType).toMatchObject({ busName: 'line_bus' })
    expect(state.editors.find((model) => model.meta.name === 'Head1')?.meta).toMatchObject({ busName: 'line_bus' })
  })

  it('registers the devices of a duplicated bus', () => {
    const store = busWithOpenDevice()
    expect(store.getState().remoteDeviceActions.duplicate('pn_bus', 'pn_copy')).toEqual({ ok: true })
    const copy = store.getState().project.data.remoteDevices?.find((d) => d.name === 'pn_copy')
    const child = copy?.profinetConfig?.devices[0]
    expect(child?.name).not.toBe('Head1')
    expect(store.getState().files[child?.name ?? '']).toMatchObject({ type: 'profinet-device', filePath: 'pn_copy' })
  })
})
