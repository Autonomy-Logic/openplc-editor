// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'
import type { BoardInfo } from '@root/middleware/shared/ports/types'

import { AgentShell } from '../agent-shell'
import { AgentOverlay } from '../overlay'

const SERIAL_SCREEN = {
  sections: [
    {
      id: 'serial',
      title: 'Serial Port',
      layout: 'form',
      fields: [
        { id: 'baud_rate', label: 'Baud Rate', type: 'select', options: ['9600', '115200'], default: '115200' },
        { id: 'timeout', type: 'number', min: 1, max: 100 },
        { id: 'ip', type: 'ip-address' },
      ],
    },
    { id: 'slots', layout: 'module-slots' },
  ],
}

const BOARD = (packageId: string): BoardInfo => ({
  compiler: 'arduino-cli',
  core: 'arduino:avr',
  platform: 'arduino:avr:mega',
  preview: '',
  specs: {},
  serialPorts: ['Serial'],
  defaultSerial: 'Serial',
  capabilities: { modbusTcpMaster: true, networkSockets: 4 },
  vpp: {
    packageId,
    vendor: 'Vendor',
    deviceId: 'dev',
    packagePath: `/packages/${packageId}`,
    screens: { Serial: SERIAL_SCREEN },
    moduleSystem: null,
  },
})

let store: OpenPLCStore
let overlay: AgentOverlay
let shell: AgentShell

async function run(command: string) {
  const result = await shell.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result
}

beforeEach(() => {
  store = createTestStore()
  store.getState().deviceActions.setAvailableOptions({
    availableBoards: new Map([
      ['Board A', BOARD('com.vendor.a')],
      ['Board B', BOARD('com.vendor.b')],
    ]),
  })
  store.getState().deviceActions.setDeviceBoard('Board A')
  overlay = new AgentOverlay(store)
  shell = new AgentShell(overlay)
})

describe('device commands', () => {
  it('lists boards and vendor screens with their fields', async () => {
    expect((await run('openplc device boards')).stdout).toContain('Board B')
    const screens = (await run('openplc device screens')).stdout
    expect(screens).toContain('section serial (form)')
    expect(screens).toContain('baud_rate: select [9600|115200]')
  })

  it('sets vendor form fields with validation', async () => {
    await run('openplc device screen set Serial serial baud_rate=9600 timeout=10')
    const [command] = overlay.pendingCommands()
    expect(command.summary).toContain('baud_rate = "9600"')
    expect((await shell.run('openplc device screen set Serial serial baud_rate=1')).stderr).toContain(
      'baud_rate must be one of',
    )
    expect((await shell.run('openplc device screen set Serial serial timeout=500')).stderr).toContain(
      'between 1 and 100',
    )
    expect((await shell.run('openplc device screen set Serial serial ip=999.1.1.1')).stderr).toContain('IPv4')
    expect(await overlay.acceptCommand(command.id)).toEqual({ ok: true })
    expect((await run('cat devices/configuration.json')).stdout).toContain('9600')
  })

  it('refuses layouts the shell cannot set', async () => {
    const result = await shell.run('openplc device screen set Serial slots x=1')
    expect(result.stderr).toContain('module-slots layout')
  })

  it('switches board in the overlay only', async () => {
    await run('openplc device board "Board B"')
    expect(store.getState().deviceDefinitions.configuration.deviceBoard).toBe('Board A')
    expect((await run('openplc device show')).stdout).toContain('Board B')
    expect((await shell.run('openplc device board Nope')).stderr).toContain('not available')
  })

  it('changes persistent storage', async () => {
    await run('openplc device storage set enabled=true flushSeconds=30')
    expect(overlay.pendingCommands()[0].summary).toContain('flushSeconds')
  })

  it('mounts the vendor package read-only, and no libraries folder', async () => {
    expect((await run('ls /packages/com.vendor.a/screens')).stdout).toContain('Serial.json')
    expect((await shell.run('ls /libraries')).exitCode).not.toBe(0)
    const write = await shell.run('echo x > /packages/com.vendor.a/package.json')
    expect(write.exitCode).not.toBe(0)
    expect(write.stderr).toContain('read-only')
    expect((await shell.run('rm /packages/com.vendor.a/package.json')).stderr).toContain('read-only')
  })
})
