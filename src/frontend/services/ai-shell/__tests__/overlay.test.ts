// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'
import { findAllReferencesToDataType } from '@root/frontend/utils/data-type-references'

import { listProjectFiles } from '../../save-actions'
import { AgentShell } from '../agent-shell'
import { AgentOverlay, type ChangeCommand } from '../overlay'
import { copyProjectState, createShadowStore } from '../shadow-store'

const MAIN = 'pous/programs/main.st'
const RENAMED = 'pous/programs/Main2.st'
const NO_IMPACT = findAllReferencesToDataType('A', [], [], [], [])

let store: OpenPLCStore
let overlay: AgentOverlay
let shell: AgentShell

async function run(command: string) {
  const result = await shell.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result
}

const liveFile = (path: string): string | undefined =>
  listProjectFiles(store).find((spec) => spec.path === path)?.content

const livePous = (): string[] => store.getState().project.data.pous.map((pou) => pou.name)

const commandId = (summary: string): string =>
  overlay.pendingCommands().find((command) => command.summary.includes(summary))?.id ?? ''

const editMain = () => run(`sed -i 's/END_PROGRAM/x := 1;\\nEND_PROGRAM/' ${MAIN}`)

const userEditsMain = () =>
  store.getState().projectActions.updatePou({ name: 'main', content: { language: 'st', value: 'y := 2;' } })

beforeEach(() => {
  store = createTestStore()
  expect(store.getState().pouActions.create({ type: 'program', name: 'main', language: 'st' }).ok).toBe(true)
  overlay = new AgentOverlay(store)
  shell = new AgentShell(overlay)
})

describe('the saved state after an accepted text change', () => {
  const markAllSaved = () => {
    for (const name of Object.keys(store.getState().files))
      store.getState().fileActions.updateFile({ name, saved: true })
    store.getState().workspaceActions.setEditingState('saved')
  }

  it('leaves the project saved while the change is pending', async () => {
    markAllSaved()
    await editMain()
    expect(store.getState().workspace.editingState).toBe('saved')
    expect(store.getState().files['main']?.saved).toBe(true)
  })

  it('marks the file and the workspace unsaved on accept', async () => {
    markAllSaved()
    await editMain()
    expect(await overlay.acceptAll()).toEqual({ ok: true })
    expect(store.getState().workspace.editingState).toBe('unsaved')
    expect(store.getState().files['main']?.saved).toBe(false)
  })

  it('marks the workspace unsaved when the accepted file has no tab entry', async () => {
    markAllSaved()
    await editMain()
    store.getState().fileActions.removeFile({ name: 'main' })
    expect(await overlay.acceptAll()).toEqual({ ok: true })
    expect(store.getState().workspace.editingState).toBe('unsaved')
  })

  it('keeps the project saved when the change is rejected', async () => {
    markAllSaved()
    await editMain()
    await overlay.rejectAll()
    expect(store.getState().workspace.editingState).toBe('saved')
    expect(store.getState().files['main']?.saved).toBe(true)
  })
})

describe('accepting in the order the agent worked', () => {
  it('accepts a write made before a rename of the same element, then the rename', async () => {
    await editMain()
    await run('openplc pou rename main Main2')
    expect(await overlay.acceptAll()).toEqual({ ok: true })
    expect(livePous()).toEqual(['Main2'])
    expect(liveFile(RENAMED)).toContain('x := 1;')
    expect(overlay.hasPending()).toBe(false)
    expect(await overlay.failures()).toEqual([])
    expect(await overlay.textChanges()).toEqual([])
  })

  it('accepts a write made after a command once the command is in the project', async () => {
    await run('openplc pou rename main Main2')
    await run(`sed -i 's/END_PROGRAM/x := 1;\\nEND_PROGRAM/' ${RENAMED}`)
    expect(await overlay.acceptAll()).toEqual({ ok: true })
    expect(liveFile(RENAMED)).toContain('x := 1;')
    expect(overlay.hasPending()).toBe(false)
  })

  it('refuses a command while an earlier write to a listed file is pending', async () => {
    await editMain()
    await run('openplc task add Fast --interval T#10ms')
    const refused = await overlay.acceptCommand(commandId('Fast'))
    expect(refused).toEqual({
      ok: false,
      reason: `accept or reject the changes to ${MAIN} first; changes apply in order`,
    })
    expect(store.getState().project.data.configurations.resource.tasks).toEqual([])
    const [change] = await overlay.textChanges()
    expect(await overlay.acceptText(MAIN, change.shadow)).toEqual({ ok: true })
    expect(await overlay.acceptCommand(commandId('Fast'))).toEqual({ ok: true })
    expect(store.getState().project.data.configurations.resource.tasks.map((task) => task.name)).toEqual(['Fast'])
    expect(overlay.hasPending()).toBe(false)
  })

  it('accepts with a rename the earlier write to the file the rename took away', async () => {
    await editMain()
    await run('openplc pou rename main Main2')
    expect((await overlay.textChanges()).map((change) => change.path)).toEqual([RENAMED])
    expect(await overlay.acceptCommand(commandId('Rename POU'))).toEqual({ ok: true })
    expect(liveFile(RENAMED)).toContain('x := 1;')
    expect(overlay.hasPending()).toBe(false)
    expect(await overlay.failures()).toEqual([])
  })

  it('still refuses a command while an earlier command is pending', async () => {
    await run('openplc pou create A --type program --language st')
    await run('openplc pou create B --type program --language st')
    const refused = await overlay.acceptCommand(commandId('program B'))
    expect(refused.ok).toBe(false)
    expect(livePous()).toEqual(['main'])
  })

  it('reports the change that did not apply and leaves it and the later ones pending', async () => {
    await editMain()
    await run('openplc task add Fast --interval T#10ms')
    userEditsMain()
    const result = await overlay.acceptAll()
    expect(result.ok).toBe(false)
    expect(result).toMatchObject({ reason: expect.stringContaining('was changed by the user') })
    expect(liveFile(MAIN)).not.toContain('x := 1;')
    expect(store.getState().project.data.configurations.resource.tasks).toEqual([])
    expect(overlay.pendingCommands()).toHaveLength(1)
  })

  it('reports a write whose file is gone, and lets it be dismissed', async () => {
    await editMain()
    store.getState().pouActions.delete('main')
    const result = await overlay.acceptAll()
    expect(result).toEqual({ ok: false, reason: `${MAIN} no longer exists` })
    expect(await overlay.failures()).toEqual([`${MAIN} no longer exists`])
    expect(overlay.hasPending()).toBe(true)
    await overlay.discardFailed()
    expect(overlay.hasPending()).toBe(false)
    expect(await overlay.failures()).toEqual([])
  })

  it('drops a write the project already holds instead of blocking later commands on it', async () => {
    await editMain()
    await run('openplc task add Fast --interval T#10ms')
    const [change] = await overlay.textChanges()
    const shadow = await overlay.shadowStore()
    const body = shadow.getState().project.data.pous.find((pou) => pou.name === 'main')?.body.value
    store.getState().projectActions.updatePou({
      name: 'main',
      content: { language: 'st', value: typeof body === 'string' ? body : '' },
    })
    expect(liveFile(MAIN)).toBe(change.shadow)
    expect(await overlay.acceptCommand(commandId('Fast'))).toEqual({ ok: true })
    expect(overlay.hasPending()).toBe(false)
  })
})

describe('changes that come only from a command', () => {
  const USER = 'pous/function-blocks/Fb.st'

  beforeEach(async () => {
    await run('openplc datatype create Point --kind structure')
    await run('openplc pou create Fb --type function-block --language st')
    await run(`sed -i 's/END_VAR/  p : Point;\\nEND_VAR/' ${USER}`)
    expect(await overlay.acceptAll()).toEqual({ ok: true })
    await run('openplc datatype rename Point Coord')
  })

  it('marks them with the command, and marks no file the agent wrote', async () => {
    const [rename] = overlay.pendingCommands()
    const changes = await overlay.textChanges()
    const derived = changes.find((change) => change.path === USER)
    expect(derived?.shadow).toContain('p : Coord;')
    expect(derived?.command).toEqual({ id: rename.id, summary: rename.summary })
    expect(changes.find((change) => change.path === 'datatypes/Coord.dt')?.command?.id).toBe(rename.id)

    await editMain()
    expect((await overlay.textChanges()).find((change) => change.path === MAIN)?.command).toBeUndefined()
  })

  it('refuses accepting one as a file, and settles it with its command', async () => {
    const [rename] = overlay.pendingCommands()
    const derived = (await overlay.textChanges()).find((change) => change.path === USER)
    expect(await overlay.acceptText(USER, derived?.shadow ?? '')).toEqual({
      ok: false,
      reason: `accept or reject '${rename.summary}'`,
    })
    expect(liveFile(USER)).toContain('p : Point;')
    expect(await overlay.acceptCommand(rename.id)).toEqual({ ok: true })
    expect(liveFile(USER)).toContain('p : Coord;')
    expect(await overlay.textChanges()).toEqual([])
  })
})

describe('conflicts and the read base', () => {
  const MOTOR = 'pous/programs/Motor.st'

  it('detects a user edit to a file created by an accepted command', async () => {
    await run('openplc pou create Motor --type program --language st')
    await run(`sed -i 's/END_PROGRAM/x := 1;\\nEND_PROGRAM/' ${MOTOR}`)
    expect(await overlay.acceptCommand(commandId('Motor'))).toEqual({ ok: true })
    const [pending] = await overlay.textChanges()
    expect(pending.path).toBe(MOTOR)
    expect(pending.conflict).toBeUndefined()

    store.getState().projectActions.updatePou({ name: 'Motor', content: { language: 'st', value: 'y := 2;' } })
    const [conflicting] = await overlay.textChanges()
    expect(conflicting.conflict).toBeDefined()
    expect((await overlay.acceptText(MOTOR, conflicting.shadow)).ok).toBe(false)
    expect(liveFile(MOTOR)).toContain('y := 2;')
  })

  it('does not read a change made by an accepted command as a user edit', async () => {
    await run('openplc datatype create Point --kind structure')
    await run('openplc pou create Fb --type function-block --language st')
    await run(`sed -i 's/END_VAR/  p : Point;\\nEND_VAR/' pous/function-blocks/Fb.st`)
    expect(await overlay.acceptAll()).toEqual({ ok: true })
    await run('openplc datatype rename Point Coord')
    await run(`sed -i 's/END_VAR/  q : Coord;\\nEND_VAR/' pous/function-blocks/Fb.st`)
    expect(await overlay.acceptCommand(commandId('Rename data type'))).toEqual({ ok: true })
    const [change] = await overlay.textChanges()
    expect(change.path).toBe('pous/function-blocks/Fb.st')
    expect(change.conflict).toBeUndefined()
    expect(await overlay.acceptText(change.path, change.shadow)).toEqual({ ok: true })
    expect(liveFile('pous/function-blocks/Fb.st')).toContain('q : Coord;')
  })

  it('lets the agent overwrite a file again after its change was accepted', async () => {
    const first = (liveFile(MAIN) ?? '').replace('END_PROGRAM', 'x := 1;\nEND_PROGRAM')
    expect(await overlay.writeText(MAIN, first)).toEqual({ ok: true })
    expect(await overlay.acceptText(MAIN, first)).toEqual({ ok: true })
    const second = first.replace('x := 1;', 'x := 2;')
    expect(await overlay.writeText(MAIN, second)).toEqual({ ok: true })
    expect((await overlay.textChanges()).map((change) => change.path)).toEqual([MAIN])
  })

  it('lets the agent write a file it read before its creation was accepted', async () => {
    await run('openplc pou create Motor --type program --language st')
    const created = (await run(`cat ${MOTOR}`)).stdout
    expect(await overlay.acceptCommand(commandId('Motor'))).toEqual({ ok: true })
    const next = created.replace('END_PROGRAM', 'x := 1;\nEND_PROGRAM')
    expect(await overlay.writeText(MOTOR, next)).toEqual({ ok: true })
  })

  it('still refuses a write over a file the user changed since the agent read it', async () => {
    userEditsMain()
    const refused = await overlay.writeText(MAIN, 'PROGRAM main\nEND_PROGRAM\n')
    expect(refused.ok).toBe(false)
  })
})

describe('unparsed data type files', () => {
  const BROKEN = 'datatypes/Broken.dt'
  const VALID = 'TYPE Broken : STRUCT\n  x : INT;\nEND_STRUCT\nEND_TYPE\n'

  beforeEach(() => {
    store
      .getState()
      .projectActions.setUnparsedDataTypeFiles([{ relativePath: BROKEN, content: 'TYPE Broken : STRUCT x INT' }])
  })

  it('refuses text that still does not parse, with the parse error', async () => {
    const result = await overlay.writeText(BROKEN, 'TYPE Broken : STRUCT x : ; END_TYPE')
    expect(result.ok).toBe(false)
    expect(result).toMatchObject({ reason: expect.stringMatching(/\S/) })
    expect(overlay.hasPending()).toBe(false)
  })

  it('creates the data type from text that parses and drops the unparsed entry on accept', async () => {
    expect(await overlay.writeText(BROKEN, VALID)).toEqual({ ok: true })
    expect(store.getState().project.data.dataTypes).toEqual([])
    const shadow = await overlay.shadowStore()
    expect(shadow.getState().project.data.dataTypes.map((dataType) => dataType.name)).toEqual(['Broken'])
    expect(shadow.getState().unparsedDataTypeFiles).toEqual([])

    const [change] = await overlay.textChanges()
    expect(change.path).toBe(BROKEN)
    expect(await overlay.acceptText(BROKEN, change.shadow)).toEqual({ ok: true })
    expect(store.getState().project.data.dataTypes.map((dataType) => dataType.name)).toEqual(['Broken'])
    expect(store.getState().unparsedDataTypeFiles).toEqual([])
    expect(overlay.hasPending()).toBe(false)
  })
})

describe('global variable list open in code view', () => {
  const PLANT = 'globals/Plant.gvl'

  it('keeps the accepted declarations when the next snapshot folds the code view in', async () => {
    expect(store.getState().globalVariableListActions.create('Plant').ok).toBe(true)
    const before = [...listProjectFiles(store)].length
    expect(before).toBeGreaterThan(0)
    store.getState().editorActions.updateModelStructureForName('Plant', {
      display: 'code',
      code: 'VAR_GLOBAL\nEND_VAR',
    })
    overlay = new AgentOverlay(store)
    const text = 'VAR_GLOBAL\n  level : REAL;\nEND_VAR\n'
    expect(await overlay.writeText(PLANT, text)).toEqual({ ok: true })
    const [change] = await overlay.textChanges()
    expect(change.shadow).toContain('level')
    expect(await overlay.acceptText(PLANT, change.shadow)).toEqual({ ok: true })

    listProjectFiles(store)
    const list = store.getState().project.data.globalVariableLists?.find((candidate) => candidate.name === 'Plant')
    expect(list?.variables.map((variable) => variable.name)).toEqual(['level'])
    expect(await overlay.textChanges()).toEqual([])
  })
})

describe('shadow store', () => {
  it('holds no dialog state of the live editor', () => {
    const resolve = vi.fn()
    store.setState({
      pendingDatatypeRename: {
        oldName: 'A',
        newName: 'B',
        impact: NO_IMPACT,
        resolve,
      },
      pendingDatatypeDelete: { name: 'A', impact: NO_IMPACT },
    })
    store.getState().modalActions.openModal('confirm-delete-element', { name: 'main', elementType: 'pou' })

    const shadow = createShadowStore(store)
    expect(shadow.getState().pendingDatatypeRename).toBeNull()
    expect(shadow.getState().pendingDatatypeDelete).toBeNull()
    expect(shadow.getState().pendingHmiRename).toBeNull()
    expect(Object.values(shadow.getState().modals).some((modal) => modal.open)).toBe(false)

    shadow.getState().modalActions.openModal('confirm-delete-element', { name: 'x', elementType: 'pou' })
    copyProjectState(store, shadow)
    expect(shadow.getState().modals['confirm-delete-element'].data).toBeNull()
    expect(store.getState().modals['confirm-delete-element'].open).toBe(true)
    expect(store.getState().pendingDatatypeRename).not.toBeNull()
  })

  it('renames a data type in the overlay without answering a dialog the user has open', async () => {
    await run('openplc datatype create Point --kind structure')
    await run('openplc pou create Fb --type function-block --language st')
    await run(`sed -i 's/END_VAR/  p : Point;\\nEND_VAR/' pous/function-blocks/Fb.st`)
    expect(await overlay.acceptAll()).toEqual({ ok: true })
    const resolve = vi.fn()
    store.setState({
      pendingDatatypeRename: {
        oldName: 'Point',
        newName: 'Other',
        impact: NO_IMPACT,
        resolve,
      },
    })
    await run('openplc datatype rename Point Coord')
    expect(resolve).not.toHaveBeenCalled()
    expect(store.getState().pendingDatatypeRename).not.toBeNull()
    expect((await run('ls datatypes')).stdout).toContain('Coord.dt')
  })
})

describe('commands reviewed as one change', () => {
  const body = (target: OpenPLCStore): string =>
    String(target.getState().project.data.pous.find((pou) => pou.name === 'main')?.body.value ?? '')

  let refusedOnLive: string[]

  const step = (text: string, key: string | null = 'layout'): ChangeCommand => ({
    id: text,
    summary: `step ${text}`,
    ...(key ? { group: { key, summary: (commands: number) => `${commands} steps` } } : {}),
    apply: (target) => {
      if (target === store && refusedOnLive.includes(text)) return { ok: false, reason: `${text} is refused` }
      target.getState().projectActions.updatePou({
        name: 'main',
        content: { language: 'st', value: `${body(target)}${text};` },
      })
      return { ok: true }
    },
  })

  const pending = (): { id: string; summary: string }[] =>
    overlay.pendingCommands().map(({ id, summary }) => ({ id, summary }))

  const runAll = async (...commands: ChangeCommand[]) => {
    for (const command of commands) expect(await overlay.runCommand(command)).toEqual({ ok: true })
  }

  beforeEach(() => {
    refusedOnLive = []
    store.getState().projectActions.updatePou({ name: 'main', content: { language: 'st', value: '' } })
  })

  it('merges three commands of one group into one change', async () => {
    await runAll(step('a'), step('b'), step('c'))
    expect(pending()).toEqual([{ id: 'a', summary: '3 steps' }])
    expect(body(await overlay.shadowStore())).toBe('a;b;c;')
    expect(body(store)).toBe('')
  })

  it('starts a new group after a different command', async () => {
    await runAll(step('a'), step('b'), step('x', null), step('c'), step('d', 'other'))
    expect(pending()).toEqual([
      { id: 'a', summary: '2 steps' },
      { id: 'x', summary: 'step x' },
      { id: 'c', summary: 'step c' },
      { id: 'd', summary: 'step d' },
    ])
  })

  it('accepts the whole group at once', async () => {
    await runAll(step('a'), step('b'), step('c'))
    expect(await overlay.acceptCommand('a')).toEqual({ ok: true })
    expect(body(store)).toBe('a;b;c;')
    expect(overlay.hasPending()).toBe(false)
  })

  it('rejects the whole group at once', async () => {
    await runAll(step('a'), step('b'), step('c'))
    await overlay.rejectCommand('a')
    expect(overlay.hasPending()).toBe(false)
    expect(body(store)).toBe('')
    expect(body(await overlay.shadowStore())).toBe('')
  })

  it('keeps what was applied and leaves the rest pending when a later command of the group fails', async () => {
    await runAll(step('a'), step('b'), step('c'))
    refusedOnLive = ['b']
    const result = await overlay.acceptCommand('a')
    expect(result).toMatchObject({ ok: false })
    expect(result.ok ? '' : result.reason).toContain('1 of its 3 steps were applied')
    expect(result.ok ? '' : result.reason).toContain('b is refused')
    expect(body(store)).toBe('a;')
    expect(pending()).toEqual([{ id: 'a', summary: '2 steps' }])
    expect(body(await overlay.shadowStore())).toBe('a;b;c;')

    refusedOnLive = []
    expect(await overlay.acceptAll()).toEqual({ ok: true })
    expect(body(store)).toBe('a;b;c;')
    expect(overlay.hasPending()).toBe(false)
  })

  it('applies nothing when the first command of the group fails', async () => {
    await runAll(step('a'), step('b'))
    refusedOnLive = ['a']
    expect(await overlay.acceptCommand('a')).toEqual({ ok: false, reason: 'a is refused' })
    expect(body(store)).toBe('')
    expect(pending()).toEqual([{ id: 'a', summary: '2 steps' }])
  })

  it('applies nothing more to the project once it is disposed during an accept of everything', async () => {
    const closing: ChangeCommand = {
      ...step('a', null),
      apply: (target) => {
        const result = step('a', null).apply(target)
        if (target === store) overlay.dispose()
        return result
      },
    }
    await runAll(closing, step('b', null), step('c', null))
    expect(await overlay.acceptAll()).toEqual({ ok: false, reason: 'the project was closed' })
    expect(body(store)).toBe('a;')
    expect(overlay.hasPending()).toBe(false)
    expect(await overlay.acceptAll()).toEqual({ ok: false, reason: 'the project was closed' })
    expect(await overlay.runCommand(step('d'))).toEqual({ ok: false, reason: 'the project was closed' })
    expect(body(store)).toBe('a;')
  })

  it('stops a grouped accept between its commands once it is disposed', async () => {
    const closing: ChangeCommand = {
      ...step('a'),
      apply: (target) => {
        const result = step('a').apply(target)
        if (target === store) overlay.dispose()
        return result
      },
    }
    await runAll(closing, step('b'), step('c'))
    expect(await overlay.acceptCommand('a')).toEqual({ ok: false, reason: 'the project was closed' })
    expect(body(store)).toBe('a;')
  })
})
