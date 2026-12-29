// @vitest-environment node
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { runEsiParseOp } from '@root/backend/shared/ethercat/esi-parse-ops'
import { createEsiRepositoryPort } from '@root/backend/shared/ethercat/esi-repository-port'
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'
import { setShellEsiPort } from '@root/middleware/shared/ports/esi-port-registry'
import type { EsiRowStore, EsiStoredRow } from '@root/middleware/shared/ports/esi-repository-mechanisms'
import type { ConfiguredEtherCATDevice } from '@root/middleware/shared/ports/esi-types'
import { decodeXmlBytes } from '@root/middleware/shared/utils/ethercat/esi-zip-import'

import { AgentShell } from '../agent-shell'
import { AgentOverlay } from '../overlay'

const FIXTURES = join(__dirname, '../../../../backend/shared/ethercat/__tests__/fixtures')
const read = (name: string): string => decodeXmlBytes(new Uint8Array(readFileSync(join(FIXTURES, name))))

function memoryStore(): EsiRowStore {
  const rows: EsiStoredRow[] = []
  const xml = new Map<string, string>()
  return {
    list: () => Promise.resolve(rows.map((row) => ({ ...row }))),
    insert: (row, text) => {
      rows.push(row)
      xml.set(row.id, text)
      return Promise.resolve(row)
    },
    update: () => Promise.resolve(),
    remove: () => Promise.resolve(),
    clear: () => Promise.resolve(),
    readXml: (id) => {
      const text = xml.get(id)
      return text === undefined ? Promise.reject(new Error('XML file not found')) : Promise.resolve(text)
    },
  }
}

let store: OpenPLCStore
let overlay: AgentOverlay
let shell: AgentShell
let ek1818 = ''
let servo = ''
let coupler = ''
let modules = ''

const slaves = async (): Promise<ConfiguredEtherCATDevice[]> =>
  (await overlay.shadowStore()).getState().project.data.remoteDevices?.find((device) => device.name === 'bus')
    ?.ethercatConfig?.devices ?? []

async function run(command: string) {
  const result = await shell.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result
}

beforeAll(async () => {
  const port = createEsiRepositoryPort({
    parser: { run: (request) => Promise.resolve(runEsiParseOp(request)) },
    store: memoryStore(),
  })
  const add = async (file: string): Promise<string> => {
    const saved = await port.parseAndSaveFile(file, read(file))
    if (!saved.success || !saved.item) throw new Error(`${file} not parsed`)
    return saved.item.id
  }
  ek1818 = await add('esi-real/beckhoff-ek1818.xml')
  servo = await add('cia402-servo-esi.xml')
  coupler = await add('esi-real/phoenix-axl-f-bk-ec.xml')
  modules = await add('esi-real/phoenix-axl-f-io-modules.xml')
  setShellEsiPort(port)
})

afterAll(() => setShellEsiPort(null))

beforeEach(async () => {
  store = createTestStore()
  overlay = new AgentOverlay(store)
  shell = new AgentShell(overlay)
  await run('openplc remote-device create bus --protocol ethercat')
})

describe('openplc ethercat', () => {
  it('lists the ESI repository with the references to add by', async () => {
    const listed = (await run('openplc ethercat esi list')).stdout
    expect(listed).toContain(`  ${ek1818}:0  Beckhoff Automation GmbH & Co. KG  EK1818  0x071a2c52  0x00100000  8/4`)
    expect(listed).toContain('modular coupler')
    expect(listed).toContain(`  ${modules}:0x000D0D03  Phoenix Contact  AXL F DI8/2`)
    const filtered = (await run('openplc ethercat esi list ek1818')).stdout
    expect(filtered).not.toContain('Phoenix')
  })

  it('sets the bus, refusing values outside the range the editor allows', async () => {
    await run('openplc ethercat bus bus networkInterface=enp3s0 cycleTimeUs=2000 enabled=true taskPriority=20')
    const shown = (await run('openplc ethercat bus bus')).stdout
    expect(shown).toContain('  networkInterface = enp3s0')
    expect(shown).toContain('  cycleTimeUs = 2000')
    expect(shown).toContain('  taskPriority = 20')
    expect((await shell.run('openplc ethercat bus bus cycleTimeUs=50')).exitCode).toBe(2)
    expect((await shell.run('openplc ethercat bus bus colour=red')).exitCode).toBe(2)
    expect((await shell.run('openplc ethercat bus nope cycleTimeUs=2000')).stderr).toContain(
      "no EtherCAT bus named 'nope'",
    )
  })

  it('adds slaves from the repository with their channels on free addresses, pending review', async () => {
    await run('openplc pin list')
    expect((await run(`openplc ethercat slave add bus ${ek1818}:0`)).stdout).toContain('Add EK1818 to bus')
    await run(`openplc ethercat slave add bus ${ek1818}:0`)
    const [first, second] = await slaves()
    expect(first).toMatchObject({ name: 'EK1818', position: 1, addedFrom: 'repository', vendorId: '0x00000002' })
    expect(second).toMatchObject({ name: 'EK1818_01', position: 2 })
    expect(first.channelMappings.map((mapping) => mapping.iecLocation).slice(0, 2)).toEqual(['%IX0.0', '%IX0.1'])
    expect(second.channelMappings[0].iecLocation).toBe('%IX1.0')
    expect(store.getState().project.data.remoteDevices ?? []).toEqual([])
    expect((await run('openplc ethercat slave list bus')).stdout).toContain('  2  EK1818_01  0x00000002')
    expect((await overlay.acceptAll()).ok).toBe(true)
    const live = store.getState().project.data.remoteDevices?.[0].ethercatConfig?.devices ?? []
    expect(live.map((slave) => [slave.id, slave.name])).toEqual([
      [first.id, 'EK1818'],
      [second.id, 'EK1818_01'],
    ])
    expect(store.getState().files['EK1818']).toMatchObject({ type: 'ethercat-device' })
  })

  it('shows, renames, moves, configures and removes a slave', async () => {
    await run(`openplc ethercat slave add bus ${ek1818}:0 --name inputs`)
    await run(`openplc ethercat slave add bus ${servo}:0`)
    const shown = (await run('openplc ethercat slave show bus inputs')).stdout
    expect(shown).toContain('  addressing.ethercatAddress = 0')
    expect(shown).toContain('  rx  0x1600  Digital Outputs  assigned, fixed, mandatory  5 entries')
    expect(shown).toContain('  0x1a00-0x6000-0x1  Input 1  input  BOOL  %IX0.0')
    await run('openplc ethercat slave set bus inputs addressing.ethercatAddress=1001 watchdog.smWatchdogEnabled=false')
    await run('openplc ethercat slave rename bus inputs front_io')
    await run('openplc ethercat slave move bus front_io 2')
    const [servoSlave, renamed] = [...(await slaves())].sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    expect(renamed).toMatchObject({ name: 'front_io', position: 2 })
    expect(renamed.config.addressing.ethercatAddress).toBe(1001)
    expect(renamed.config.watchdog.smWatchdogEnabled).toBe(false)
    expect(servoSlave.cia402?.enabled).toBe(true)
    await run(`openplc ethercat slave set bus ${servoSlave.name} cia402.enabled=false`)
    await run('openplc ethercat slave remove bus front_io')
    const left = await slaves()
    expect(left.map((slave) => slave.name)).toEqual([servoSlave.name])
    expect(left[0].cia402?.enabled).toBe(false)
  })

  it('names channels by the rule of every I/O screen, and edits startup parameters and PDO assignment', async () => {
    await run(`openplc ethercat slave add bus ${ek1818}:0 --name io`)
    await run(`openplc ethercat slave add bus ${servo}:0 --name drive`)
    await run('openplc ethercat alias bus io "Input 1" start_button')
    await run('openplc ethercat alias bus io 0x1600-0x7000-0x1 lamp')
    expect((await run('openplc ethercat slave show bus io')).stdout).toContain(
      'Input 1  input  BOOL  %IX0.0  start_button',
    )
    expect((await shell.run('openplc ethercat alias bus io "Input 2" lamp')).stderr).toContain('already assigned')
    expect((await shell.run('openplc ethercat alias bus io "Input 99" x')).stderr).toContain("no channel 'Input 99'")
    await run('openplc ethercat alias bus io "Input 1" ""')
    const [io, drive] = await slaves()
    expect(io.channelMappings[0].alias ?? '').toBe('')

    const sdo = drive.sdoConfigurations?.[0]
    if (!sdo) throw new Error('the servo has no startup parameters')
    await run(`openplc ethercat sdo set bus drive ${sdo.index}:${sdo.subIndex} 0x10`)
    expect((await run('openplc ethercat slave show bus drive --sdo')).stdout).toContain(
      `  ${sdo.index}:${sdo.subIndex}  `,
    )
    expect((await slaves())[1].sdoConfigurations?.[0].value).toBe('0x10')
    expect((await shell.run(`openplc ethercat sdo set bus drive ${sdo.index}:${sdo.subIndex} fast`)).exitCode).toBe(2)
    expect((await shell.run('openplc ethercat sdo set bus drive 0xFFFF:0 1')).stderr).toContain('no startup parameter')

    expect((await shell.run('openplc ethercat pdo unassign bus io 0x1600')).stderr).toContain('is mandatory')
    const optional = [...(drive.rxPdos ?? []), ...(drive.txPdos ?? [])].find((pdo) => !pdo.mandatory)
    if (optional) {
      await run(`openplc ethercat pdo unassign bus drive ${optional.index}`)
      const after = (await slaves())[1]
      const pdo = [...(after.rxPdos ?? []), ...(after.txPdos ?? [])].find(
        (candidate) => candidate.index === optional.index,
      )
      expect(pdo?.assigned).toBe(false)
    }
  })

  it('builds a modular station: coupler, modules in slots, a module channel alias', async () => {
    await run(`openplc ethercat slave add bus ${coupler}:0 --name rack`)
    expect((await run('openplc ethercat check')).stdout).toContain('requires at least 1 module')
    await run(`openplc ethercat module add bus rack ${modules}:0x000D0D03`)
    await run(`openplc ethercat module add bus rack ${modules}:0x000100D5`)
    const [rack] = await slaves()
    expect(rack.modules?.map((module) => module.slot)).toEqual([1, 2])
    const [inputs, outputs] = rack.modules ?? []
    expect((await run('openplc ethercat slave list bus')).stdout).toContain(`    slot 1  rack/${inputs.name}  `)
    const channel = inputs.channelMappings[0].channelId
    await run(`openplc ethercat alias bus "rack/${inputs.name}" ${channel} door`)
    expect((await run(`openplc ethercat slave show bus "rack/${inputs.name}"`)).stdout).toContain('door')
    await run(`openplc ethercat module move bus rack "${outputs.name}" up`)
    expect((await slaves())[0].modules?.find((module) => module.id === outputs.id)?.slot).toBe(1)
    await run(`openplc ethercat module remove bus rack "${inputs.name}"`)
    expect((await slaves())[0].modules?.map((module) => module.id)).toEqual([outputs.id])
    expect((await shell.run(`openplc ethercat module add bus rack ${modules}:0xDEAD`)).exitCode).toBe(2)
  })

  it('refuses unknown slaves and references, and reports usage', async () => {
    expect((await shell.run('openplc ethercat slave add bus nothing:0')).exitCode).toBe(2)
    expect((await shell.run('openplc ethercat slave remove bus ghost')).stderr).toContain("no slave 'ghost'")
    expect((await shell.run('openplc ethercat slave set bus ghost addressing.ethercatAddress=1')).stderr).toContain(
      "no slave 'ghost'",
    )
    await run(`openplc ethercat slave add bus ${ek1818}:0 --name io`)
    expect((await shell.run('openplc ethercat slave set bus io addressing.colour=1')).stderr).toContain(
      'is not a setting',
    )
    expect((await shell.run('openplc ethercat slave set bus io addressing.ethercatAddress=-4')).stderr).toContain(
      'whole number',
    )
    expect((await shell.run(`openplc ethercat slave add bus ${ek1818}:0 --name io`)).stderr).toContain('already in use')
    expect((await shell.run('openplc ethercat frobnicate')).exitCode).toBe(2)
    expect((await run('openplc ethercat --help')).stdout).toContain('openplc ethercat slave add')
  })

  it('says so where there is no ESI repository', async () => {
    setShellEsiPort(null)
    expect((await run('openplc ethercat esi list')).stdout).toContain('not available here')
    expect((await shell.run('openplc ethercat slave add bus x:0')).exitCode).toBe(2)
  })
})
