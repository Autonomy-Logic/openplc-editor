// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'

import { AgentShell } from '../agent-shell'
import { AgentOverlay } from '../overlay'

let store: OpenPLCStore
let overlay: AgentOverlay
let shell: AgentShell

async function run(command: string) {
  const result = await shell.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result
}

async function acceptAll() {
  for (const command of overlay.pendingCommands()) expect(await overlay.acceptCommand(command.id)).toEqual({ ok: true })
}

beforeEach(() => {
  store = createTestStore()
  overlay = new AgentOverlay(store)
  shell = new AgentShell(overlay)
})

describe('S7 data block commands', () => {
  const blocks = () =>
    store.getState().project.data.servers?.find((s) => s.name === 's7')?.s7commSlaveConfig?.dataBlocks

  beforeEach(async () => {
    await run('openplc server create s7 --protocol s7comm')
    await run('openplc server data-block add s7 --db 1 --size 4 --type memory')
    await run('openplc server data-block add s7 --db 5 --size 8 --type int_memory --start 10 --description Speeds')
    await acceptAll()
  })

  it('adds data blocks with the fields the S7 screen sets', () => {
    expect(blocks()).toEqual([
      { dbNumber: 1, description: '', sizeBytes: 4, mapping: { type: 'memory', startBuffer: 0, bitAddressing: false } },
      {
        dbNumber: 5,
        description: 'Speeds',
        sizeBytes: 8,
        mapping: { type: 'int_memory', startBuffer: 10, bitAddressing: false },
      },
    ])
  })

  it('changes and removes a block by its DB number', async () => {
    await run('openplc server data-block set s7 5 size=16 bits=true')
    await run('openplc server data-block remove s7 1')
    await acceptAll()
    expect(blocks()).toEqual([
      {
        dbNumber: 5,
        description: 'Speeds',
        sizeBytes: 16,
        mapping: { type: 'int_memory', startBuffer: 10, bitAddressing: true },
      },
    ])
  })

  it('refuses duplicates, ranges, unknown types and missing blocks', async () => {
    expect((await shell.run('openplc server data-block add s7 --db 5 --size 2 --type memory')).stderr).toContain(
      'DB5 exists',
    )
    expect((await shell.run('openplc server data-block add s7 --db 0 --size 2 --type memory')).exitCode).toBe(2)
    expect((await shell.run('openplc server data-block add s7 --db 2 --size 2 --type float')).exitCode).toBe(2)
    expect((await shell.run('openplc server data-block set s7 9 size=2')).stderr).toContain('has no DB9')
    expect((await shell.run('openplc server data-block set s7 5 db=1')).stderr).toContain('DB1 exists')
    expect(overlay.pendingCommands()).toEqual([])
  })
})

describe('HMI settings commands', () => {
  const settings = () => store.getState().project.data.hmi?.settings

  beforeEach(async () => {
    await run('openplc hmi create screen Main')
    await acceptAll()
  })

  it('sets values the settings screen offers, validated by its schema', async () => {
    await run(
      'openplc hmi settings set startScreen=Main framePeriodMs=200 pin.enabled=true pin.value=1234 roles.Main=engineer,operator',
    )
    await run('openplc hmi settings set relock.minutes=30')
    await acceptAll()
    expect(settings()).toMatchObject({
      startScreen: 'Main',
      framePeriodMs: 200,
      pin: { enabled: true, value: '1234' },
      roles: { Main: { engineer: true, operator: true, viewer: false } },
      relock: { mode: 'idle', minutes: 30 },
    })
    await run('openplc hmi settings set relock.mode=never')
    await acceptAll()
    expect(settings()?.relock).toEqual({ mode: 'never' })
  })

  it('refuses values the schema rejects', async () => {
    expect((await shell.run('openplc hmi settings set framePeriodMs=5')).stderr).toContain('framePeriodMs')
    expect((await shell.run('openplc hmi settings set pin.enabled=true pin.value=12')).stderr).toContain('PIN')
    expect((await shell.run('openplc hmi settings set startScreen=Nope')).stderr).toContain('not a screen')
    expect((await shell.run('openplc hmi settings set colour=red')).exitCode).toBe(2)
    expect(overlay.pendingCommands()).toEqual([])
  })
})
