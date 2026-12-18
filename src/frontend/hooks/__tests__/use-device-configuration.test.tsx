/**
 * useDeviceConfiguration: the ESI description of a device whose file id changes (a relink)
 * while the load of its previous file is still running.
 */
import { act, renderHook, waitFor } from '@testing-library/react'

import type { EsiPort } from '../../../middleware/shared/ports/esi-port'
import type { ConfiguredEtherCATDevice, ESIDevice } from '../../../middleware/shared/ports/esi-types'
import { EDITOR_CAPABILITIES } from '../../../middleware/shared/ports/platform-capabilities'
import { createStoreWrapper, createTestPorts, createTestStore } from '../../store/testing'
import { useDeviceConfiguration } from '../use-device-configuration'

type DeviceLoad = Awaited<ReturnType<EsiPort['loadDeviceFull']>>

const esiDevice: ESIDevice = {
  type: { productCode: '#x1', revisionNo: '#x1', name: 'Coupler' },
  name: 'Coupler',
  fmmu: [],
  syncManagers: [],
  rxPdo: [],
  txPdo: [
    {
      index: '#x1A00',
      name: 'Inputs',
      fixed: true,
      mandatory: true,
      smIndex: 3,
      entries: [{ index: '#x6000', subIndex: '1', bitLen: 16, name: 'Value', dataType: 'UINT' }],
    },
  ],
}

const configured = (repositoryItemId: string): ConfiguredEtherCATDevice => ({
  id: 'coupler',
  name: 'Coupler',
  esiDeviceRef: { repositoryItemId, deviceIndex: 0 },
  vendorId: '#x2',
  productCode: '#x1',
  revisionNo: '#x1',
  addedFrom: 'repository',
  config: {
    startupChecks: { checkVendorId: true, checkProductCode: true },
    addressing: { ethercatAddress: 0 },
    timeouts: { sdoTimeoutMs: 3000, initToPreOpTimeoutMs: 3000, safeOpToOpTimeoutMs: 10000 },
    watchdog: { smWatchdogEnabled: true, smWatchdogMs: 100, pdiWatchdogEnabled: true, pdiWatchdogMs: 100 },
    distributedClocks: {
      dcEnabled: false,
      dcSyncUnitCycleUs: 1000,
      dcSync0Enabled: false,
      dcSync0CycleUs: 0,
      dcSync0ShiftUs: 0,
      dcSync1Enabled: false,
      dcSync1CycleUs: 0,
      dcSync1ShiftUs: 0,
    },
  },
  channelMappings: [],
})

it('keeps the outcome of the load for the current file when the load of the previous file ends last', async () => {
  let endOldLoad: (load: DeviceLoad) => void = () => undefined
  const esi: Partial<EsiPort> = {
    loadDeviceFull: (itemId) =>
      itemId === 'old-file'
        ? new Promise<DeviceLoad>((resolve) => {
            endOldLoad = resolve
          })
        : Promise.resolve({ success: true, device: esiDevice }),
    loadRepositoryLight: () => Promise.resolve({ success: true, items: [] }),
  }
  const wrapper = createStoreWrapper(createTestStore(), createTestPorts({ capabilities: EDITOR_CAPABILITIES, esi }))
  const { result, rerender } = renderHook(
    ({ device }: { device: ConfiguredEtherCATDevice }) =>
      useDeviceConfiguration({
        device,
        projectPath: '/project',
        externalAddresses: new Set(),
        onUpdateDevice: () => undefined,
        onUpdateChannelMappings: () => undefined,
        onEnrichDevice: () => undefined,
      }),
    { wrapper, initialProps: { device: configured('old-file') } },
  )

  rerender({ device: configured('new-file') })
  await waitFor(() => expect(result.current.channels).toHaveLength(1))

  await act(async () => {
    endOldLoad({ success: false, error: 'XML file not found' })
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  expect(result.current.channelLoadError).toBeNull()
  expect(result.current.isLoadingChannels).toBe(false)
  expect(result.current.channels).toHaveLength(1)
})
