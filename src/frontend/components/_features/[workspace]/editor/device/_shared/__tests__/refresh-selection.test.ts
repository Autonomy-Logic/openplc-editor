import type { OrchestratorInfo } from '../../../../../../../../middleware/shared/ports/orchestrator-port'
import type { DeviceVpp } from '../../../../../../../../middleware/shared/ports/vpp-types'
import type { SelectedDevice } from '../../../../../../../store/slices/device'
import { refreshSelection } from '../refresh-selection'

const VPP: DeviceVpp = { packageId: 'com.weidmuller.ucontrol', version: '0.3.0', contentHash: 'sha256:abc' }

function selection(vpp: DeviceVpp | null | undefined): SelectedDevice {
  return {
    orchestratorId: 'o1',
    orchestratorAgentId: 'agent-1',
    deviceId: 'd1',
    deviceName: 'Line 1',
    ...(vpp !== undefined ? { vpp } : {}),
  }
}

function listing(vpp: DeviceVpp | null | undefined): OrchestratorInfo[] {
  return [
    {
      id: 'o1',
      name: 'Node',
      agentId: 'agent-1',
      description: null,
      devices: [{ id: 'd1', name: 'Line 1', status: 'active', active: true, ...(vpp !== undefined ? { vpp } : {}) }],
    },
  ]
}

describe('refreshSelection', () => {
  it('keeps the same selection when the listing says the same', () => {
    const current = selection({ ...VPP, deviceId: 'uc20-m3000' })

    expect(refreshSelection(current, listing({ ...VPP, deviceId: 'uc20-m3000' }))).toBe(current)
  })

  it('treats an absent and a null device as the same', () => {
    const current = selection(VPP)

    expect(refreshSelection(current, listing({ ...VPP, deviceId: null }))).toBe(current)
  })

  it('takes the device of the package from the listing when the selection has none', () => {
    const refreshed = refreshSelection(selection(VPP), listing({ ...VPP, deviceId: 'uc20-m3000' }))

    expect(refreshed?.vpp).toEqual({ ...VPP, deviceId: 'uc20-m3000' })
  })

  it('takes a different device of the same package from the listing', () => {
    const refreshed = refreshSelection(
      selection({ ...VPP, deviceId: 'uc20-m3000' }),
      listing({ ...VPP, deviceId: 'uc20-r2500' }),
    )

    expect(refreshed?.vpp?.deviceId).toBe('uc20-r2500')
  })

  it('keeps a selection whose vPLC the listing no longer has', () => {
    const current = { ...selection(VPP), deviceId: 'gone' }

    expect(refreshSelection(current, listing(VPP))).toBe(current)
  })
})
