// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'
import type { BoardInfo, DevicePin } from '@root/middleware/shared/ports/types'

import { AgentShell } from '../agent-shell'
import { AgentOverlay } from '../overlay'

const UNO: BoardInfo = {
  compiler: 'arduino-cli',
  core: 'arduino:avr',
  platform: 'arduino:avr:uno',
  preview: '',
  specs: {},
  serialPorts: ['Serial'],
  defaultSerial: 'Serial',
  pins: {
    defaultDin: ['2', '3', '4'],
    defaultDout: ['7', '8'],
    defaultAin: ['A0'],
    defaultAout: ['9'],
    pull: { options: ['none', 'up'], default: 'none', pins: { '4': { fixed: 'up' } } },
  },
}

const RACK: BoardInfo = {
  ...UNO,
  compiler: 'openplc-compiler',
  pins: undefined,
  capabilities: { pinMapping: false, vppIo: true },
}

const CHANNELS = [
  {
    slot: 1,
    moduleId: 'di8',
    moduleName: 'DI8',
    channelName: 'DI1',
    channelType: 'input',
    dataType: 'BOOL',
    iecAddress: '%IX0.0',
    alias: '',
  },
  {
    slot: 1,
    moduleId: 'di8',
    moduleName: 'DI8',
    channelName: 'DI2',
    channelType: 'input',
    dataType: 'BOOL',
    iecAddress: '%IX0.1',
    alias: 'door',
  },
]

let store: OpenPLCStore
let overlay: AgentOverlay
let shell: AgentShell

const pins = (target: OpenPLCStore = store): DevicePin[] => {
  const state = target.getState().deviceDefinitions
  return state.pinMapping.pinsByBoard[state.configuration.deviceBoard] ?? []
}
const row = (pin: DevicePin): string =>
  `${pin.pin} ${pin.pinType} ${pin.address} ${pin.alias ?? ''} ${pin.pull ?? ''}`.trim()

async function run(command: string) {
  const result = await shell.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result
}

beforeEach(() => {
  store = createTestStore()
  expect(store.getState().pouActions.create({ type: 'program', name: 'main', language: 'st' }).ok).toBe(true)
  store.getState().deviceActions.setAvailableOptions({
    availableBoards: new Map([
      ['Uno', UNO],
      ['Rack', RACK],
    ]),
  })
  store.getState().deviceActions.setDeviceBoard('Uno')
  overlay = new AgentOverlay(store)
  shell = new AgentShell(overlay)
})

describe('openplc pin', () => {
  it('maps pins, giving each the next address of its type, pending review', async () => {
    await run('openplc pin add 2 --type digitalInput --alias start --pull up')
    await run('openplc pin add 3 --type digitalInput')
    await run('openplc pin add 7 --type digitalOutput --alias lamp')
    await run('openplc pin add A0 --type analogInput')
    expect(pins()).toEqual([])
    const shadow = await overlay.shadowStore()
    expect(pins(shadow).map(row)).toEqual([
      '2 digitalInput %IX0.0 start up',
      '3 digitalInput %IX0.1',
      '7 digitalOutput %QX0.0 lamp',
      'A0 analogInput %IW0',
    ])
    const listed = (await run('openplc pin list')).stdout
    expect(listed).toContain('  2  digitalInput  %IX0.0  start  up')
    expect(listed).toContain('  digitalInput: 4')
    expect(listed).toContain('  digitalOutput: 8')
    expect((await run('cat devices/pin-mapping.json')).stdout).toContain('"alias": "lamp"')
    expect((await overlay.acceptAll()).ok).toBe(true)
    expect(pins().map(row)).toEqual(pins(shadow).map(row))
  })

  it('changes type, alias and pull, and follows a renamed alias in the variables that use it', async () => {
    await run('openplc pin add 2 --type digitalInput --alias start')
    await run(`sed -i 's/END_VAR/  Go AT start : BOOL;\\nEND_VAR/' pous/programs/main.st`)
    await run('openplc pin set 2 alias=go_button pull=up')
    expect((await run('cat pous/programs/main.st')).stdout).toContain('AT go_button')
    await run('openplc pin set 2 type=digitalOutput')
    expect(pins(await overlay.shadowStore()).map(row)).toEqual(['2 digitalOutput %QX0.0 go_button up'])
    await run('openplc pin set 2 alias=')
    expect(pins(await overlay.shadowStore())[0].alias).toBe('')
  })

  it('removes a pin and closes the gap in the addresses of its type', async () => {
    await run('openplc pin add 2 --type digitalInput && openplc pin add 3 --type digitalInput && openplc pin remove 2')
    expect(pins(await overlay.shadowStore()).map(row)).toEqual(['3 digitalInput %IX0.0'])
  })

  it('refuses what the pin table refuses, and leaves no half-made pin', async () => {
    await run('openplc pin add 2 --type digitalInput --alias start')
    const cases: Array<[string, string]> = [
      ['openplc pin add 2 --type digitalOutput', "pin '2' is already mapped"],
      ['openplc pin add 3 --type digitalInput --alias start', 'already assigned'],
      ['openplc pin add 3 --type digitalInput --alias "two words"', 'must be a single word'],
      ['openplc pin add "bad pin" --type digitalInput', 'Pin must contain only'],
      ['openplc pin set 9 alias=x', "no pin '9' is mapped"],
      ['openplc pin set 2 pull=down', 'allows pull none|up'],
      ['openplc pin remove 9', "no pin '9' is mapped"],
    ]
    for (const [command, reason] of cases) {
      const result = await shell.run(command)
      expect(`${command}: ${result.exitCode}`).toBe(`${command}: 1`)
      expect(result.stderr).toContain(reason)
    }
    await run('openplc pin add 7 --type digitalOutput')
    expect((await shell.run('openplc pin set 7 pull=up')).stderr).toContain('digital inputs only')
    expect((await shell.run('openplc pin add 4 --type digitalInput --pull none')).stderr).toContain('allows pull up')
    expect(pins(await overlay.shadowStore()).map((pin) => pin.pin)).toEqual(['2', '7'])
  })

  it('reports usage for bad arguments', async () => {
    expect((await shell.run('openplc pin add 2')).exitCode).toBe(2)
    expect((await shell.run('openplc pin add 2 --type relay')).exitCode).toBe(2)
    expect((await shell.run('openplc pin set 2 colour=red')).exitCode).toBe(2)
  })

  it('keeps the row the user selected in the pin table', async () => {
    store.getState().deviceActions.createNewPin()
    store.getState().deviceActions.updatePin({ pin: '2' })
    store.getState().deviceActions.selectPinTableRow(0)
    await run('openplc pin add 3 --type digitalInput && openplc pin set 3 alias=stop')
    expect((await overlay.acceptAll()).ok).toBe(true)
    expect(store.getState().deviceDefinitions.pinMapping.currentSelectedPinTableRow).toBe(0)
    expect(pins().map((pin) => pin.pin)).toEqual(['2', '3'])
  })

  it('says so when the board has no pin table', async () => {
    store.getState().deviceActions.setDeviceBoard('Rack')
    expect((await run('openplc pin list')).stdout).toContain("the board 'Rack' has no pin table")
    expect((await shell.run('openplc pin add 2 --type digitalInput')).stderr).toContain('has no pin table')
  })
})

describe('openplc io', () => {
  beforeEach(() => {
    store.getState().deviceActions.setDeviceBoard('Rack')
    store.getState().deviceActions.setVendorScreenData('io-mapping', { entries: CHANNELS })
  })

  it('lists the channels and names one', async () => {
    expect((await run('openplc io list')).stdout).toContain('  1  DI8  DI2  BOOL  %IX0.1  door')
    expect((await run('openplc io alias 1 DI1 gate')).stdout).toContain(
      "Name channel DI1 of slot 1 'gate' (pending review)",
    )
    expect((await run('openplc io list')).stdout).toContain('  1  DI8  DI1  BOOL  %IX0.0  gate')
    expect((await shell.run('openplc pin list')).stdout).toContain('its I/O is listed by openplc io list')
  })

  it('refuses a taken alias and an unknown channel', async () => {
    expect((await shell.run('openplc io alias 1 DI1 door')).stderr).toContain('already assigned')
    expect((await shell.run('openplc io alias 2 DI1 x')).stderr).toContain("no channel 'DI1' in slot 2")
    expect((await shell.run('openplc io alias one DI1 x')).exitCode).toBe(2)
  })
})
