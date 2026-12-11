import { EDITOR_CAPABILITIES, WEB_CAPABILITIES } from '../../../middleware/shared/ports/platform-capabilities'
import { targetScreenFor, targetScreenLeafName } from '../target-screen'

describe('targetScreenFor', () => {
  it('gives the desktop its Board Settings', () => {
    expect(targetScreenFor(EDITOR_CAPABILITIES)).toBe('board-settings')
  })

  it('gives a fleet build its Edge Devices', () => {
    expect(targetScreenFor(WEB_CAPABILITIES)).toBe('edge-devices')
  })

  it('gives a build served by the device it programs its Target Settings', () => {
    expect(targetScreenFor({ ...WEB_CAPABILITIES, hasLocalVplcTargets: true })).toBe('target-settings')
  })

  it('gives nothing to a build with no target of any kind', () => {
    expect(
      targetScreenFor({ hasLocalVplcTargets: false, hasOrchestratorDevices: false, hasLocalSerialPorts: false }),
    ).toBeNull()
  })
})

describe('targetScreenLeafName', () => {
  it('names the leaf each screen opens from', () => {
    expect(targetScreenLeafName('edge-devices')).toBe('Edge Devices')
    expect(targetScreenLeafName('target-settings')).toBe('Configuration')
    expect(targetScreenLeafName('board-settings')).toBe('Configuration')
  })
})
