// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'

import { AgentShell } from '../agent-shell'
import { AgentOverlay } from '../overlay'

let store: OpenPLCStore
let overlay: AgentOverlay
let shell: AgentShell

const summaries = (): string[] => overlay.pendingCommands().map((command) => command.summary)

async function run(command: string) {
  const result = await shell.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result
}

async function acceptAll(): Promise<void> {
  for (const command of overlay.pendingCommands()) expect(await overlay.acceptCommand(command.id)).toEqual({ ok: true })
}

beforeEach(() => {
  store = createTestStore()
  expect(store.getState().pouActions.create({ type: 'program', name: 'main', language: 'st' }).ok).toBe(true)
  overlay = new AgentOverlay(store)
  shell = new AgentShell(overlay)
})

describe('server commands', () => {
  it('creates a Modbus server and changes its port, listing the effect', async () => {
    await run('openplc server create mb --protocol modbus-tcp')
    await run('openplc server set mb port=5020 enabled=true')
    expect(summaries()[1]).toMatch(/^Server mb: .*port: 502 → 5020/)
    expect(store.getState().project.data.servers ?? []).toHaveLength(0)
    expect((await run('cat devices/servers/mb.json')).stdout).toContain('5020')
    await acceptAll()
    expect(store.getState().project.data.servers?.[0]?.modbusSlaveConfig?.port).toBe(5020)
  })

  it('refuses invalid values without recording anything', async () => {
    await run('openplc server create mb --protocol modbus-tcp')
    const result = await shell.run('openplc server set mb port=70000')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('port must be between 1 and 65535')
    expect(summaries()).toHaveLength(1)
  })

  it('refuses unknown settings', async () => {
    await run('openplc server create mb --protocol modbus-tcp')
    expect((await shell.run('openplc server set mb color=red')).stderr).toContain("unknown setting 'color'")
  })

  it('shows a lowered OPC-UA security profile as its own reviewable item', async () => {
    await run('openplc server create ua --protocol opcua')
    await run('openplc server profile add ua --name open --policy None --mode None --auth Anonymous')
    expect(summaries()[1]).toContain('Add OPC-UA server ua security profile open')
    expect(summaries()[1]).toContain('"None"')
  })

  it('hides OPC-UA user passwords in the summary', async () => {
    await run('openplc server create ua --protocol opcua')
    await run('openplc server user add ua --username op --password s3cret --role operator')
    expect(summaries()[1]).not.toContain('s3cret')
    expect(summaries()[1]).toContain('(hidden)')
  })

  it('renames and deletes a server', async () => {
    await run('openplc server create s7 --protocol s7comm')
    await run('openplc server set s7 port=1102')
    await run('openplc server rename s7 plc')
    expect((await run('ls devices/servers')).stdout.trim()).toBe('plc.json')
    await run('openplc server delete plc')
    expect((await shell.run('ls devices/servers')).stdout).not.toContain('plc.json')
  })

  it('refuses deleting a server or remote device that does not exist, or an element of another kind', async () => {
    await run('openplc server create mb --protocol modbus-tcp')
    await run('openplc remote-device create io1 --protocol modbus-tcp')
    const refused = async (command: string, reason: string) => {
      const result = await shell.run(command)
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain(reason)
    }
    await refused('openplc server delete nope', 'server nope does not exist')
    await refused('openplc server delete main', 'server main does not exist')
    await refused('openplc server delete io1', 'server io1 does not exist')
    await refused('openplc remote-device delete mb', 'remote device mb does not exist')
    expect(summaries()).toHaveLength(2)
    expect((await run('ls devices/servers devices/remote pous/programs')).stdout).toContain('main.st')
    await acceptAll()
    expect(store.getState().project.data.pous.map((pou) => pou.name)).toEqual(['main'])
    expect(store.getState().project.data.servers?.map((server) => server.name)).toEqual(['mb'])
  })

  it('refuses raw edits of server files', async () => {
    await run('openplc server create mb --protocol modbus-tcp')
    const result = await shell.run("sed -i 's/502/503/' devices/servers/mb.json")
    expect(result.stderr).toContain('configuration changes only through openplc commands')
  })
})

describe('remote device commands', () => {
  it('configures a Modbus device with an IO group and an alias', async () => {
    await run('openplc remote-device create io1 --protocol modbus-tcp')
    await run('openplc remote-device set io1 host=192.168.0.10 port=502')
    await run('openplc remote-device io-group add io1 --name coils --functionCode 1 --offset 0 --length 8')
    await run('openplc remote-device alias io1 coils 0 Start')
    await acceptAll()
    const device = store.getState().project.data.remoteDevices?.find((d) => d.name === 'io1')
    expect(device?.modbusTcpConfig?.host).toBe('192.168.0.10')
    const group = device?.modbusTcpConfig?.ioGroups[0]
    expect(group?.ioPoints).toHaveLength(8)
    expect(group?.ioPoints?.[0]?.alias).toBe('Start')
  })

  it('refuses a bad function code', async () => {
    await run('openplc remote-device create io1 --protocol modbus-tcp')
    const result = await shell.run(
      'openplc remote-device io-group add io1 --name x --functionCode 7 --offset 0 --length 1',
    )
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain('functionCode must be one of')
  })
})

describe('task, instance and global variable commands', () => {
  it('adds a task and an instance of a program', async () => {
    await run('openplc task add fast --interval T#10ms --priority 1')
    await run('openplc instance add inst1 --task fast --program main')
    await acceptAll()
    const resource = store.getState().project.data.configurations.resource
    expect(resource.tasks.some((t) => t.name === 'fast' && t.interval === 'T#10ms')).toBe(true)
    expect(resource.instances.some((i) => i.name === 'inst1' && i.program === 'main')).toBe(true)
  })

  it('refuses an instance of a missing program and deleting a task in use', async () => {
    await run('openplc task add fast --interval T#10ms')
    expect((await shell.run('openplc instance add i --task fast --program nope')).stderr).toContain(
      'program nope does not exist',
    )
    await run('openplc instance add i --task fast --program main')
    expect((await shell.run('openplc task delete fast')).stderr).toContain('still runs instances')
  })

  it('refuses a task or instance name that is taken or is not an identifier', async () => {
    await run('openplc task add fast --interval T#10ms')
    await run('openplc task add slow --interval T#100ms')
    await run('openplc instance add i1 --task fast --program main')
    await run('openplc instance add i2 --task slow --program main')
    const refused = async (command: string, reason: string) => {
      const result = await shell.run(command)
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain(reason)
    }
    await refused('openplc task set fast name=slow', 'task slow already exists')
    await refused('openplc task set fast name=SLOW', 'task SLOW already exists')
    await refused('openplc task set fast name=1st', "task name '1st' contains illegal characters")
    await refused('openplc task add "my task" --interval T#10ms', "task name 'my task' contains illegal characters")
    await refused('openplc task add Fast --interval T#10ms', 'task Fast already exists')
    await refused('openplc instance set i1 name=i2', 'instance i2 already exists')
    await refused('openplc instance set i1 name=a-b', "instance name 'a-b' contains illegal characters")
    await refused('openplc instance add IF --task fast --program main', "instance name 'IF' is a reserved word")
    await refused('openplc instance add I1 --task fast --program main', 'instance I1 already exists')
    expect(summaries()).toHaveLength(4)
    await acceptAll()
    const resource = store.getState().project.data.configurations.resource
    expect(resource.tasks.map((task) => task.name)).toEqual(['fast', 'slow'])
    expect(resource.instances.map((instance) => instance.name)).toEqual(['i1', 'i2'])
  })

  it('renames a task together with the instances that run on it', async () => {
    await run('openplc task add fast --interval T#10ms')
    await run('openplc task add slow --interval T#100ms')
    await run('openplc instance add i1 --task fast --program main')
    await run('openplc instance add i2 --task slow --program main')
    await run('openplc task set fast name=quick priority=2')
    await run('openplc instance set i2 name=second')
    await acceptAll()
    const resource = store.getState().project.data.configurations.resource
    expect(resource.tasks.map((task) => [task.name, task.priority])).toEqual([
      ['quick', 2],
      ['slow', 0],
    ])
    expect(resource.instances).toEqual([
      { name: 'i1', task: 'quick', program: 'main' },
      { name: 'second', task: 'slow', program: 'main' },
    ])
  })

  it('edits resource globals as text', async () => {
    const write = await shell.run("printf 'VAR_GLOBAL\\n  motorSpeed : INT;\\nEND_VAR\\n' > globals/Resource.var")
    expect(write.stderr).toBe('')
    const [change] = await overlay.textChanges()
    expect(change.path).toBe('globals/Resource.var')
    await overlay.acceptText(change.path, change.shadow)
    expect(store.getState().project.data.configurations.resource.globalVariables.map((v) => v.name)).toEqual([
      'motorSpeed',
    ])
  })

  it('creates a global variable list and edits it as text', async () => {
    await run('openplc gvl create Plant')
    const edit = await shell.run("printf 'VAR_GLOBAL\\n  level : REAL;\\nEND_VAR\\n' > globals/Plant.gvl")
    expect(edit.stderr).toBe('')
    expect((await run('cat globals/Plant.gvl')).stdout).toContain('level')
  })

  it('refuses invalid global declarations', async () => {
    const result = await shell.run("printf 'VAR_GLOBAL\\n  bad :\\nEND_VAR\\n' > globals/Resource.var")
    expect(result.stderr).toContain('write refused')
  })
})
