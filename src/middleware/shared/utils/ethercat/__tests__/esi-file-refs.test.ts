import type { EsiPort } from '@root/middleware/shared/ports/esi-port'
import type {
  ConfiguredEtherCATDevice,
  ConfiguredEtherCATModule,
  ESIRepositoryItemLight,
} from '@root/middleware/shared/ports/esi-types'
import type { PLCRemoteDevice } from '@root/middleware/shared/ports/types'

import { createDefaultSlaveConfig } from '../../../../../backend/shared/ethercat/device-config-defaults'
import { esiFileUsers, loadConfiguredDeviceEsi, relinkEsiRefs } from '../esi-file-refs'

const slave = (over: Partial<ConfiguredEtherCATDevice> = {}): ConfiguredEtherCATDevice => ({
  id: 's',
  name: 'Coupler',
  esiDeviceRef: { repositoryItemId: 'gone', deviceIndex: 0 },
  vendorId: '0x00000230',
  productCode: '0x4F911C30',
  revisionNo: '0x00000001',
  addedFrom: 'repository',
  config: createDefaultSlaveConfig(),
  channelMappings: [],
  ...over,
})

const mod = (slot: number, repositoryItemId: string, ident: string): ConfiguredEtherCATModule => ({
  id: `m${slot}`,
  slot,
  name: `M${slot}`,
  ident,
  esiModuleRef: { repositoryItemId, moduleIdent: ident },
  channelMappings: [],
})

/** A repository file: its vendor id, `[productCode, revisionNo]` per device entry, and module idents. */
const file = (
  id: string,
  vendorId: string,
  devices: Array<[string, string]>,
  moduleIdents: string[] = [],
): ESIRepositoryItemLight => ({
  id,
  filename: `${id}.xml`,
  vendor: { id: vendorId, name: 'vendor' },
  devices: devices.map(([productCode, revisionNo]) => ({
    type: { productCode, revisionNo, name: 'device' },
    name: 'device',
    inputChannelCount: 0,
    outputChannelCount: 0,
    totalInputBytes: 0,
    totalOutputBytes: 0,
  })),
  modules: moduleIdents.map((ident) => ({ ident, name: ident })),
  loadedAt: '2026-01-01T00:00:00.000Z',
})

describe('relinkEsiRefs', () => {
  test('a device and its modules whose files are gone are linked to the files of the same hardware', () => {
    const coupler = slave({
      esiDeviceRef: { repositoryItemId: 'gone', deviceIndex: 1 },
      modules: [mod(1, 'gone', '0x00091F84'), mod(2, 'gone-too', '0x01012FA0'), mod(3, 'kept', '0x1')],
    })
    const repository = [
      file('other-vendor', '#x2', [['#x4F911C30', '#x1']], ['#x91F84', '16854944']),
      // Two entries of the same product and revision: the stored index picks between them.
      file(
        'new',
        '560',
        [
          ['#x4f911c30', '1'],
          ['#x4f911c30', '1'],
        ],
        ['#x00091f84'],
      ),
      file('io', '#x230', [], ['16854944']),
      file('kept', '#x230', [], ['#x1']),
    ]

    const linked = relinkEsiRefs(coupler, repository)

    expect(linked?.esiDeviceRef).toEqual({ repositoryItemId: 'new', deviceIndex: 1 })
    expect(linked?.modules?.map((m) => m.esiModuleRef)).toEqual([
      { repositoryItemId: 'new', moduleIdent: '0x00091F84' },
      { repositoryItemId: 'io', moduleIdent: '0x01012FA0' },
      { repositoryItemId: 'kept', moduleIdent: '0x1' },
    ])
    expect(linked === null ? undefined : relinkEsiRefs(linked, repository)).toBeNull()
  })

  test('a present reference is kept, and a file of another product or revision is never used', () => {
    const repository = [
      file('here', '#x230', [['#x9', '#x9']]),
      file('revision-2', '#x230', [['#x4F911C30', '#x2']]),
      file('other-product', '#x230', [['#x4F911C31', '#x1']]),
    ]

    expect(relinkEsiRefs(slave({ esiDeviceRef: { repositoryItemId: 'here', deviceIndex: 0 } }), repository)).toBeNull()
    expect(relinkEsiRefs(slave(), repository)).toBeNull()
  })
})

test('esiFileUsers names the devices and modules that reference the files, on every bus', () => {
  const remoteDevices: PLCRemoteDevice[] = [
    {
      name: 'bus_a',
      protocol: 'ethercat',
      ethercatConfig: {
        devices: [
          slave({
            name: 'Coupler',
            esiDeviceRef: { repositoryItemId: 'a', deviceIndex: 0 },
            modules: [mod(1, 'b', '0x1'), mod(2, 'c', '0x2')],
          }),
        ],
      },
    },
    {
      name: 'bus_b',
      protocol: 'ethercat',
      ethercatConfig: {
        devices: [
          slave({ name: 'Drive', esiDeviceRef: { repositoryItemId: 'b', deviceIndex: 0 } }),
          slave({ name: 'Valve', esiDeviceRef: { repositoryItemId: 'c', deviceIndex: 0 } }),
        ],
      },
    },
    { name: 'modbus', protocol: 'modbus-tcp' },
  ]

  expect(esiFileUsers(remoteDevices, ['b'])).toEqual([
    { bus: 'bus_a', device: 'Coupler', module: 'M1' },
    { bus: 'bus_b', device: 'Drive' },
  ])
  expect(esiFileUsers(remoteDevices, ['a', 'c']).map((user) => user.module ?? user.device)).toEqual([
    'Coupler',
    'M2',
    'Valve',
  ])
  expect(esiFileUsers(remoteDevices, ['unused'])).toEqual([])
})

test('a failed load names the device when its file is not in the repository, and keeps the error otherwise', async () => {
  const port = (items: ESIRepositoryItemLight[]): Pick<EsiPort, 'loadDeviceFull' | 'loadRepositoryLight'> => ({
    loadDeviceFull: () => Promise.resolve({ success: false, error: 'XML file not found' }),
    loadRepositoryLight: () => Promise.resolve({ success: true, items }),
  })

  expect(await loadConfiguredDeviceEsi(port([file('other', '#x230', [])]), slave())).toEqual({
    success: false,
    error:
      'The ESI file of this device is not in the repository (vendor 0x00000230, product code 0x4F911C30, ' +
      'revision 0x00000001). Import it in the Repository tab of the EtherCAT bus.',
  })
  expect(await loadConfiguredDeviceEsi(port([file('gone', '#x230', [])]), slave())).toEqual({
    success: false,
    error: 'XML file not found',
  })
})
