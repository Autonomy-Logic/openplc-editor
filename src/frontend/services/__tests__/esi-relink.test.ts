import { createDefaultSlaveConfig } from '../../../backend/shared/ethercat/device-config-defaults'
import type { ConfiguredEtherCATDevice, ESIRepositoryItemLight } from '../../../middleware/shared/ports/esi-types'
import type { OpenPLCStore } from '../../store'
import { createTestStore } from '../../store/testing'
import { getMemoryState } from '../../utils/toast'
import { relinkProjectEsiRefs } from '../esi-relink'

const slave = (name: string, repositoryItemId: string): ConfiguredEtherCATDevice => ({
  id: name,
  name,
  esiDeviceRef: { repositoryItemId, deviceIndex: 0 },
  vendorId: '0x00000230',
  productCode: '0x4F911C30',
  revisionNo: '0x00000001',
  addedFrom: 'repository',
  config: createDefaultSlaveConfig(),
  channelMappings: [],
})

const repository: ESIRepositoryItemLight[] = [
  {
    id: 'imported-again',
    filename: 'coupler.xml',
    vendor: { id: '#x230', name: 'vendor' },
    devices: [
      {
        type: { productCode: '#x4F911C30', revisionNo: '#x1', name: 'coupler' },
        name: 'coupler',
        inputChannelCount: 0,
        outputChannelCount: 0,
        totalInputBytes: 0,
        totalOutputBytes: 0,
      },
    ],
    loadedAt: '2026-01-01T00:00:00.000Z',
  },
]

let store: OpenPLCStore

const fileIds = () =>
  (store.getState().project.data.remoteDevices ?? []).flatMap((bus) =>
    (bus.ethercatConfig?.devices ?? []).map((device) => `${device.name}:${device.esiDeviceRef.repositoryItemId}`),
  )
const savedOf = (name: string) => store.getState().fileActions.getFile({ name }).file?.saved

beforeEach(() => {
  store = createTestStore()
  const { remoteDeviceActions, projectActions, fileActions, workspaceActions } = store.getState()
  remoteDeviceActions.create({ name: 'BusA', protocol: 'ethercat' })
  remoteDeviceActions.create({ name: 'BusB', protocol: 'ethercat' })
  projectActions.updateEthercatConfig('BusA', { devices: [slave('CouplerA', 'gone'), slave('Kept', 'imported-again')] })
  projectActions.updateEthercatConfig('BusB', { devices: [slave('CouplerB', 'gone-too')] })
  for (const [name, type, filePath] of [
    ['BusA', 'remote-device', 'BusA'],
    ['BusB', 'remote-device', 'BusB'],
    ['CouplerA', 'ethercat-device', 'BusA'],
  ] as const) {
    fileActions.addFile({ name, type, filePath })
    fileActions.updateFile({ name, saved: true })
  }
  workspaceActions.setEditingState('saved')
})

test('links the devices of every bus once, marks them unsaved and says how many', () => {
  store.getState().workspaceActions.setDebuggerVisible(true)
  expect(relinkProjectEsiRefs(store, repository)).toBe(0)
  expect(relinkProjectEsiRefs(store, [])).toBe(0)
  expect(fileIds()).toEqual(['CouplerA:gone', 'Kept:imported-again', 'CouplerB:gone-too'])
  expect(store.getState().workspace.editingState).toBe('saved')

  store.getState().workspaceActions.setDebuggerVisible(false)
  const toastsBefore = getMemoryState().toasts.map((toast) => toast.id)
  expect(relinkProjectEsiRefs(store, repository)).toBe(2)

  expect(fileIds()).toEqual(['CouplerA:imported-again', 'Kept:imported-again', 'CouplerB:imported-again'])
  expect([savedOf('BusA'), savedOf('BusB'), savedOf('CouplerA')]).toEqual([false, false, false])
  expect(store.getState().workspace.editingState).toBe('unsaved')
  const [notice] = getMemoryState().toasts
  expect(toastsBefore).not.toContain(notice?.id)
  expect(notice?.description).toBe('2 EtherCAT devices now use the ESI files in the repository.')

  expect(relinkProjectEsiRefs(store, repository)).toBe(0)
  expect(getMemoryState().toasts[0]?.id).toBe(notice?.id)
})
