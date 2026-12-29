// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'
import type { OpcUaNodeConfig } from '@root/middleware/shared/ports/types'

import { AgentShell } from '../agent-shell'
import { AgentOverlay } from '../overlay'

let store: OpenPLCStore
let overlay: AgentOverlay
let shell: AgentShell

const nodes = async (): Promise<OpcUaNodeConfig[]> =>
  (await overlay.shadowStore()).getState().project.data.servers?.find((server) => server.name === 'ua')
    ?.opcuaServerConfig?.addressSpace.nodes ?? []

async function run(command: string) {
  const result = await shell.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result
}

beforeEach(async () => {
  store = createTestStore()
  expect(store.getState().pouActions.create({ type: 'program', name: 'main', language: 'st' }).ok).toBe(true)
  expect(store.getState().pouActions.create({ type: 'program', name: 'spare', language: 'st' }).ok).toBe(true)
  expect(store.getState().pouActions.create({ type: 'function-block', name: 'Valve', language: 'st' }).ok).toBe(true)
  overlay = new AgentOverlay(store)
  shell = new AgentShell(overlay)
  await run(
    "printf 'PROGRAM main\\n  VAR\\n    Speed : INT;\\n    Running : BOOL;\\n    Delay : Valve;\\n    Levels : ARRAY[0..2] OF REAL;\\n  END_VAR\\nEND_PROGRAM\\n' > pous/programs/main.st",
  )
  await run("printf 'PROGRAM spare\\n  VAR\\n    Idle : BOOL;\\n  END_VAR\\nEND_PROGRAM\\n' > pous/programs/spare.st")
  await run(
    "printf 'FUNCTION_BLOCK Valve\\n  VAR_INPUT\\n    Open : BOOL;\\n  END_VAR\\n  VAR_OUTPUT\\n    Opened : BOOL;\\n  END_VAR\\nEND_FUNCTION_BLOCK\\n' > pous/function-blocks/Valve.st",
  )
  await run('openplc server create ua --protocol opcua')
  await run('openplc task add fast --interval T#20ms')
  await run('openplc instance add inst0 --task fast --program main')
})

describe('openplc server node', () => {
  it('lists the variables that can be exposed', async () => {
    const listed = (await run('openplc server node list ua --available')).stdout
    expect(listed).toContain('Nodes (node id, variable, type, viewer/operator/engineer):\n  none')
    expect(listed).toContain('  main:Speed  INT')
    expect(listed).toContain('  main:Delay  Valve')
    expect(listed).toContain('  spare:Idle  BOOL')
  })

  it('exposes a variable with the defaults of the editor, then changes and removes it', async () => {
    expect((await run('openplc server node add ua main:Speed')).stdout).toContain('Expose main:Speed on ua')
    const [node] = await nodes()
    expect(node).toMatchObject({
      pouName: 'main',
      variablePath: 'Speed',
      nodeId: 'PLC.main.Speed',
      browseName: 'Speed',
      nodeType: 'variable',
      permissions: { viewer: 'r', operator: 'r', engineer: 'rw' },
    })
    await run('openplc server node set ua PLC.main.Speed nodeId=Line.Speed operator=rw description="belt speed"')
    expect((await nodes())[0]).toMatchObject({
      id: node.id,
      nodeId: 'Line.Speed',
      description: 'belt speed',
      permissions: { viewer: 'r', operator: 'rw', engineer: 'rw' },
    })
    expect((await run('openplc server node list ua')).stdout).toContain('  Line.Speed  main:Speed  INT  r/rw/rw')
    await run('openplc server node remove ua line.speed')
    expect(await nodes()).toEqual([])
  })

  it('exposes a function block instance with its members, permissions applied to all of them', async () => {
    await run('openplc server node add ua main:Delay --viewer rw --displayName "Start delay"')
    const [node] = await nodes()
    expect(node.nodeType).toBe('structure')
    expect(node.displayName).toBe('Start delay')
    expect(node.fields?.length).toBeGreaterThan(0)
    expect(node.fields?.every((field) => field.permissions.viewer === 'rw')).toBe(true)
  })

  it('exposes every variable of a program, leaving out what is already a node', async () => {
    await run('openplc server node add ua main:Speed --nodeId Mine')
    await run("openplc server node add ua 'main:*'")
    const ids = (await nodes()).map((node) => node.nodeId)
    expect(ids).toContain('Mine')
    expect(ids).toContain('PLC.main.Running')
    expect(ids.filter((id) => id.endsWith('Speed'))).toEqual([])
    expect((await shell.run("openplc server node add ua 'main:*'")).stderr).toContain('nothing to add')
  })

  it('keeps the same nodes when the pending change is replayed and accepted', async () => {
    await run("openplc server node add ua 'main:*'")
    const before = (await nodes()).map((node) => node.id)
    expect(store.getState().pouActions.create({ type: 'function', name: 'Extra', language: 'st' }).ok).toBe(true)
    expect((await nodes()).map((node) => node.id)).toEqual(before)
    expect((await overlay.acceptAll()).ok).toBe(true)
    const live = store.getState().project.data.servers?.[0].opcuaServerConfig?.addressSpace.nodes ?? []
    expect(live.map((node) => node.id)).toEqual(before)
  })

  it('refuses what the node dialog refuses', async () => {
    await run('openplc server node add ua main:Speed')
    const cases: Array<[string, string]> = [
      ['openplc server node add ua main:Speed', 'is already a node'],
      ['openplc server node add ua main:Missing', "no variable 'main:Missing' can be exposed"],
      ['openplc server node add ua spare:Idle', 'program spare has no instance'],
      ['openplc server node add ua main:Running --nodeId plc.MAIN.speed', 'another node already has that node id'],
      [`openplc server node add ua main:Running --browseName ${'b'.repeat(65)}`, 'browse name is longer'],
      ['openplc server node add nope main:Running', "no OPC UA server named 'nope'"],
      ['openplc server node set ua PLC.main.Speed nodeId=', 'the node id is empty'],
      ['openplc server node set ua Unknown viewer=rw', "no node 'Unknown'"],
      ['openplc server node remove ua Unknown', "no node 'Unknown'"],
    ]
    for (const [command, reason] of cases) {
      const result = await shell.run(command)
      expect(`${command}: ${result.exitCode}`).toBe(`${command}: 1`)
      expect(result.stderr).toContain(reason)
    }
    expect((await nodes()).length).toBe(1)
  })

  it('reports usage for bad arguments', async () => {
    expect((await shell.run('openplc server node add ua Speed')).exitCode).toBe(2)
    expect((await shell.run('openplc server node add ua main:Speed --viewer admin')).exitCode).toBe(2)
    expect((await shell.run('openplc server node set ua X colour=red')).exitCode).toBe(2)
    expect((await shell.run('openplc server namespace ua "two words"')).exitCode).toBe(2)
  })

  it('sets the namespace', async () => {
    await run('openplc server namespace ua urn:plant:line1')
    expect((await run('openplc server node list ua')).stdout).toContain('Namespace: urn:plant:line1')
  })
})
