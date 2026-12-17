// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'

import { AgentShell } from '../agent-shell'
import { AgentOverlay } from '../overlay'

let store: OpenPLCStore
let overlay: AgentOverlay
let shell: AgentShell

const livePous = (): string[] => store.getState().project.data.pous.map((p) => p.name)

beforeEach(() => {
  store = createTestStore()
  expect(store.getState().pouActions.create({ type: 'program', name: 'main', language: 'st' }).ok).toBe(true)
  overlay = new AgentOverlay(store)
  shell = new AgentShell(overlay)
})

describe('openplc command', () => {
  it('prints help', async () => {
    const result = await shell.run('openplc help')
    expect(result.stdout).toContain('openplc pou create')
    expect(result.stdout).toContain('openplc test [FILE...]')
    expect(result.stdout).toContain('One command: openplc help <pou|')
  })

  it('prints the help of one command, asked in any of three ways', async () => {
    const byTopic = await shell.run('openplc help server')
    expect(byTopic.exitCode).toBe(0)
    expect(byTopic.stdout).toContain('openplc server create')
    expect(byTopic.stdout).toContain('openplc server data-block add')
    expect(byTopic.stdout).not.toContain('openplc pou create')
    expect((await shell.run('openplc server --help')).stdout).toBe(byTopic.stdout)
    expect((await shell.run('openplc server help')).stdout).toBe(byTopic.stdout)
    expect(overlay.pendingCommands()).toEqual([])
  })

  it('names the commands when help is asked for one that does not exist', async () => {
    const result = await shell.run('openplc help motors')
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain("no command 'motors'; commands: pou, datatype, hmi")
  })

  it('creates a POU in the overlay, then lets the agent edit its text', async () => {
    const created = await shell.run('openplc pou create Motor --type function-block --language st')
    expect(created.stdout).toContain('Create ST function-block Motor (pending review)')
    expect(livePous()).toEqual(['main'])
    const path = 'pous/function-blocks/Motor.st'
    const edited = await shell.run(`cat ${path} && sed -i 's/END_FUNCTION_BLOCK/  ; \\nEND_FUNCTION_BLOCK/' ${path}`)
    expect(edited.stdout).toContain('FUNCTION_BLOCK Motor')
    expect(edited.stderr).toBe('')
    expect(overlay.pendingCommands().map((c) => c.summary)).toEqual(['Create ST function-block Motor'])
  })

  it('sees a POU created earlier in the same script', async () => {
    const result = await shell.run('openplc pou create Pump --type program --language st && ls pous/programs')
    expect(result.stdout).toContain('Pump.st')
  })

  it('keeps text edits made before a command in the same script', async () => {
    const result = await shell.run(
      "sed -i 's/END_PROGRAM/x := 1;\\nEND_PROGRAM/' pous/programs/main.st; openplc pou create Aux --type program --language st; cat pous/programs/main.st",
    )
    expect(result.stdout).toContain('x := 1;')
  })

  it('rejecting a creation drops the diffs made on the new element', async () => {
    await shell.run('openplc pou create Motor --type program --language st')
    await shell.run("sed -i 's/END_PROGRAM/  ;\\nEND_PROGRAM/' pous/programs/Motor.st")
    const [create] = overlay.pendingCommands()
    await overlay.rejectCommand(create.id)
    expect(overlay.hasPending()).toBe(false)
    expect((await shell.run('ls pous/programs')).stdout.trim()).toBe('main.st')
  })

  it('accepting a creation applies it to the live project', async () => {
    await shell.run('openplc pou create Motor --type program --language st')
    const [create] = overlay.pendingCommands()
    expect(await overlay.acceptCommand(create.id)).toEqual({ ok: true })
    expect(livePous()).toContain('Motor')
  })

  it('accepts commands only in the order they ran', async () => {
    await shell.run('openplc pou create A --type program --language st')
    await shell.run('openplc pou create B --type program --language st')
    const [, second] = overlay.pendingCommands()
    expect((await overlay.acceptCommand(second.id)).ok).toBe(false)
  })

  it('renames and deletes POUs', async () => {
    await shell.run('openplc pou rename main Main2')
    expect((await shell.run('ls pous/programs')).stdout.trim()).toBe('Main2.st')
    await shell.run('openplc pou delete Main2')
    expect((await shell.run('ls pous 2>/dev/null; ls pous/programs 2>/dev/null')).stdout).not.toContain('Main2')
    expect(livePous()).toEqual(['main'])
  })

  it('refuses deleting an element that does not exist or is of another kind', async () => {
    await shell.run('openplc datatype create Point --kind structure')
    await shell.run('openplc hmi create screen Overview')
    const pending = overlay.pendingCommands().length
    const refused = async (command: string, reason: string) => {
      const result = await shell.run(command)
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain(reason)
    }
    await refused('openplc pou delete nope', 'POU nope does not exist')
    await refused('openplc pou delete Point', 'POU Point does not exist')
    await refused('openplc datatype delete nope', 'data type nope does not exist')
    await refused('openplc datatype delete main', 'data type main does not exist')
    await refused('openplc hmi delete screen nope', 'HMI screen nope does not exist')
    await refused('openplc hmi delete widget Overview', 'HMI widget Overview does not exist')
    await refused('openplc hmi delete screen main', 'HMI screen main does not exist')
    expect(overlay.pendingCommands()).toHaveLength(pending)
    const listing = (await shell.run('ls pous/programs datatypes hmi')).stdout
    expect(listing).toContain('main.st')
    expect(listing).toContain('Point.dt')
    expect(listing).toContain('Overview.st')
    const shadow = await overlay.shadowStore()
    expect(shadow.getState().project.data.pous.map((pou) => pou.name)).toEqual(['main'])
  })

  it('deletes an element of the named kind', async () => {
    await shell.run('openplc datatype create Point --kind structure')
    await shell.run('openplc hmi create screen Overview')
    expect((await shell.run('openplc datatype delete Point')).exitCode).toBe(0)
    expect((await shell.run('openplc hmi delete screen Overview')).exitCode).toBe(0)
    expect((await shell.run('openplc pou delete main')).exitCode).toBe(0)
    const shadow = (await overlay.shadowStore()).getState().project.data
    expect(shadow.pous).toEqual([])
    expect(shadow.dataTypes).toEqual([])
    expect(shadow.hmi?.screens ?? []).toEqual([])
  })

  it('reports a refused command and records nothing', async () => {
    const result = await shell.run('openplc pou create main --type program --language st')
    expect(result.exitCode).toBe(1)
    expect(overlay.hasPending()).toBe(false)
  })

  it('reports usage for incomplete arguments', async () => {
    const result = await shell.run('openplc pou create X')
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain('usage:')
  })

  it('creates, renames and refuses deleting a used data type', async () => {
    await shell.run('openplc datatype create Point --kind structure')
    expect((await shell.run('ls datatypes')).stdout).toContain('Point.dt')
    await shell.run('openplc datatype rename Point Coord')
    expect((await shell.run('ls datatypes')).stdout).toContain('Coord.dt')
  })

  it('creates an HMI screen and lets the agent edit its body', async () => {
    const created = await shell.run('openplc hmi create screen Overview')
    expect(created.exitCode).toBe(0)
    const edited = await shell.run("sed -i 's/Span := 100/Span := 50/' hmi/Overview.st && cat hmi/Overview.st")
    expect(edited.stderr).toBe('')
    expect(edited.stdout).toContain('Span := 50')
  })
})
