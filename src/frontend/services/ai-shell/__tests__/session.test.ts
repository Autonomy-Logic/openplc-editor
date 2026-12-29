// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { hasPendingAgentChanges } from '@root/frontend/store/slices/ai-shell'
import { createTestStore } from '@root/frontend/store/testing'

import {
  AGENT_REVIEW_TAB,
  agentShellSession,
  AgentShellSession,
  cancelAgentCommands,
  endAgentShellSession,
  openAgentChange,
} from '../session'

const MAIN = 'pous/programs/Main.st'

let store: OpenPLCStore
let session: AgentShellSession

async function run(command: string) {
  const result = await session.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result
}

const review = () => store.getState().aiShell

const tasks = () => store.getState().project.data.configurations.resource.tasks

beforeEach(async () => {
  store = createTestStore()
  session = agentShellSession(store)
  await run('openplc pou create Main --type program --language st')
  await session.acceptAll()
})

afterEach(() => endAgentShellSession(store))

describe('agent shell session', () => {
  it('publishes changes when a command ends and shows them in the chat, opening no tab', async () => {
    expect(hasPendingAgentChanges(store.getState())).toBe(false)
    await run(`sed -i 's/END_VAR/  speedSetpoint : INT;\\nEND_VAR/' ${MAIN}`)
    expect(review().textChanges.map((change) => change.path)).toEqual([MAIN])
    expect(review().running).toBe(false)
    expect(store.getState().ai.isChatOpen).toBe(true)
    expect(store.getState().tabs.some((tab) => tab.name === AGENT_REVIEW_TAB)).toBe(false)
    expect(hasPendingAgentChanges(store.getState())).toBe(true)
  })

  it('opens a changed POU in its own tab, and other files or the text view in the review tab', async () => {
    await run(`sed -i 's/END_VAR/  speedSetpoint : INT;\\nEND_VAR/' ${MAIN}`)
    await run('openplc pou create Extra --type function-block --language st')
    openAgentChange(store, MAIN)
    expect(store.getState().tabs.some((tab) => tab.name === AGENT_REVIEW_TAB)).toBe(false)
    expect(store.getState().editor.meta.name).toBe('Main')
    openAgentChange(store, MAIN, 'text')
    expect(store.getState().aiShell.selectedPath).toBe(MAIN)
    expect(store.getState().tabs.some((tab) => tab.name === AGENT_REVIEW_TAB)).toBe(true)
    const created = review().textChanges.find((change) => change.path.endsWith('Extra.st'))
    openAgentChange(store, created?.path ?? '')
    expect(store.getState().aiShell.selectedPath).toBe(created?.path)
    expect(store.getState().editor.meta.name).toBe(AGENT_REVIEW_TAB)
  })

  it('reviews the body of a text POU hunk by hunk, as its editor shows it', async () => {
    await run(`sed -i 's/END_PROGRAM/a := 1;\\nx := 0;\\ny := 0;\\nz := 0;\\nb := 2;\\nEND_PROGRAM/' ${MAIN}`)
    await session.acceptAll()
    await run(`sed -i 's/^a := 1;$/a := 10;/; s/^b := 2;$/b := 2;\\nc := 3;/; s/END_VAR/  c : INT;\\nEND_VAR/' ${MAIN}`)
    const pending = session.reviewOf('Main')
    expect(pending?.language).toBe('st')
    expect(pending?.isNew).toBe(false)
    expect(pending?.store.getState().workspace.isReviewOnly).toBe(true)
    expect(store.getState().workspace.isReviewOnly).toBe(false)
    expect(pending?.variablesText.before).not.toContain('c : INT;')
    expect(pending?.variablesText.after).toContain('c : INT;')
    expect(session.bodyHunks('Main')).toHaveLength(2)

    expect(await session.rejectBodyHunk('Main', 0)).toBe(true)
    expect(session.bodyHunks('Main')).toHaveLength(1)
    expect(session.reviewOf('Main')?.body?.agent).toContain('a := 1;')

    expect(await session.acceptBodyHunk('Main', 0)).toBe(true)
    const body = store.getState().project.data.pous.find((pou) => pou.name === 'Main')?.body.value
    expect(body).toContain('c := 3;')
    expect(body).toContain('a := 1;')
    expect(session.bodyHunks('Main')).toEqual([])
    expect(await session.acceptBodyHunk('Main', 4)).toBe(false)
    expect(session.reviewOf('Nothing')).toBeUndefined()
  })

  it("keeps the agent's own files when the last pending change is accepted or rejected", async () => {
    await run('echo keep > /tests/keep.st && echo note > /scratch/note.txt && echo x > /tmp/x')
    await run(`sed -i 's/END_VAR/  b : INT;\\nEND_VAR/' ${MAIN}`)
    expect(await session.acceptAll()).toBe(true)
    await run(`sed -i 's/END_VAR/  c : INT;\\nEND_VAR/' ${MAIN}`)
    expect(await session.rejectFile(MAIN)).toBe(true)
    expect(hasPendingAgentChanges(store.getState())).toBe(false)
    expect((await run('ls /tests /scratch /tmp')).stdout).toBe('/scratch:\nnote.txt\n\n/tests:\nkeep.st\n\n/tmp:\nx\n')
  })

  it("empties the agent's own files when a new conversation starts, leaving pending changes", async () => {
    await run('echo a > /tests/a.st && echo b > /scratch/b.txt && echo c > /attachments/c.txt && echo d > /tmp/d')
    await run(`sed -i 's/END_VAR/  b : INT;\\nEND_VAR/' ${MAIN}`)
    await session.clearWorkFiles()
    expect((await run('ls /tests /scratch /attachments /tmp | grep -c .')).stdout.trim()).toBe('4')
    expect(review().textChanges.map((change) => change.path)).toEqual([MAIN])
  })

  it('opens no tab when it accepts changes that create things, and keeps the tab that was showing', async () => {
    openAgentChange(store, MAIN)
    const before = store.getState().tabs.map((tab) => tab.name)
    const selected = store.getState().selectedTab
    await run('openplc pou create Extra --type function-block --language st')
    await run('openplc datatype create Point --kind structure')
    await run('openplc pou create Other --type function --language st')
    expect(await session.acceptAll()).toBe(true)
    expect(
      store
        .getState()
        .project.data.pous.map((pou) => pou.name)
        .sort(),
    ).toEqual(['Extra', 'Main', 'Other'])
    expect(store.getState().tabs.map((tab) => tab.name)).toEqual(before)
    expect(store.getState().selectedTab).toBe(selected)
    expect(store.getState().editor.meta.name).toBe('Main')
  })

  it('rejects a file back to the live content', async () => {
    await run(`sed -i 's/END_VAR/  b : INT;\\nEND_VAR/' ${MAIN}`)
    expect(await session.rejectFile(MAIN)).toBe(true)
    expect(review().textChanges).toEqual([])
  })

  it('accepts and rejects command items, reporting refusals', async () => {
    await run('openplc task add Slow --interval T#100ms')
    await run('openplc task add Fast --interval T#10ms')
    const [first, second] = review().changeItems
    expect(tasks()).toEqual([])
    expect(await session.rejectItem(second.id)).toBe(true)
    expect(tasks()).toEqual([])
    expect(await session.acceptItem(first.id)).toBe(true)
    expect(tasks()).toEqual([{ name: 'Slow', triggering: 'Cyclic', interval: 'T#100ms', priority: 0 }])
    expect(review().changeItems).toEqual([])
    expect(review().error).toBeNull()
    expect(await session.acceptItem('missing')).toBe(false)
    expect(review().error).not.toBeNull()
    expect(tasks()).toHaveLength(1)
  })

  it('accepts everything in the order the agent worked', async () => {
    await run(`sed -i 's/END_PROGRAM/x := 1;\\nEND_PROGRAM/' ${MAIN}`)
    await run('openplc pou rename Main Pump')
    await run('openplc task add Fast --interval T#10ms')
    expect(await session.acceptAll()).toBe(true)
    expect(review().error).toBeNull()
    expect(review().failures).toEqual([])
    expect(hasPendingAgentChanges(store.getState())).toBe(false)
    const pou = store.getState().project.data.pous.find((candidate) => candidate.name === 'Pump')
    expect(pou?.body.value).toContain('x := 1;')
    expect(store.getState().project.data.pous.some((candidate) => candidate.name === 'Main')).toBe(false)
    expect(tasks().map((task) => task.name)).toEqual(['Fast'])
  })

  it('reports an accept-all that did not apply everything, and dismisses what no longer applies', async () => {
    await run(`sed -i 's/END_PROGRAM/x := 1;\\nEND_PROGRAM/' ${MAIN}`)
    await run('openplc task add Fast --interval T#10ms')
    store.getState().pouActions.delete('Main')
    expect(await session.acceptAll()).toBe(false)
    expect(review().error).toBe(`${MAIN} no longer exists`)
    expect(review().failures).toEqual([`${MAIN} no longer exists`])
    expect(tasks()).toEqual([])
    expect(await session.dismissFailures()).toBe(true)
    expect(review().failures).toEqual([])
    expect(review().changeItems).toHaveLength(1)
    expect(await session.acceptAll()).toBe(true)
    expect(tasks().map((task) => task.name)).toEqual(['Fast'])
  })

  it('shows a file changed only by a command as a preview that settles with the command', async () => {
    await run('openplc datatype create Point --kind structure')
    await run(`sed -i 's/END_VAR/  p : Point;\\nEND_VAR/' ${MAIN}`)
    expect(await session.acceptAll()).toBe(true)
    await run('openplc datatype rename Point Coord')
    const [item] = review().changeItems
    const preview = review().textChanges.find((change) => change.path === MAIN)
    expect(preview?.command).toEqual(item)
    expect(preview?.agent).toContain('p : Coord;')

    expect(await session.acceptFile(MAIN)).toBe(false)
    expect(review().error).toBe(`accept or reject '${item.summary}'`)
    expect(await session.rejectFile(MAIN)).toBe(false)
    expect(review().error).toBe(`accept or reject '${item.summary}'`)
    expect(session.bodyHunks('Main')).toEqual([])
    expect(review().textChanges.some((change) => change.path === MAIN)).toBe(true)
    const live = store.getState().project.data.pous.find((pou) => pou.name === 'Main')
    expect(live?.interface?.variables.map((variable) => variable.type.value)).toEqual(['Point'])

    expect(await session.acceptItem(item.id)).toBe(true)
    expect(review().textChanges).toEqual([])
    const renamed = store.getState().project.data.pous.find((pou) => pou.name === 'Main')
    expect(renamed?.interface?.variables.map((variable) => variable.type.value)).toEqual(['Coord'])
  })

  it('runs a review action after the command that was already running', async () => {
    const running = session.run('openplc task add Late --interval T#10ms')
    const accepted = session.acceptAll()
    expect((await running).exitCode).toBe(0)
    expect(await accepted).toBe(true)
    expect(tasks().map((task) => task.name)).toEqual(['Late'])
    expect(hasPendingAgentChanges(store.getState())).toBe(false)
  })

  it('publishes the review even when a review action throws', async () => {
    await run('openplc task add T1 --interval T#20ms')
    const revision = review().revision
    const failing = vi.spyOn(session.overlay, 'rejectAll').mockRejectedValue(new Error('boom'))
    await expect(session.rejectAll()).rejects.toThrow('boom')
    failing.mockRestore()
    expect(review().revision).toBe(revision + 1)
    expect(review().changeItems).toHaveLength(1)
    expect(await session.rejectAll()).toBe(true)
  })

  it('refuses accepting a file the user changed after the agent wrote it', async () => {
    await run(`sed -i 's/END_VAR/  c : INT;\\nEND_VAR/' ${MAIN}`)
    store.getState().projectActions.updatePou({ name: 'Main', content: { language: 'st', value: 'x := 1;' } })
    await session.publish()
    expect(review().textChanges[0].conflict).toBeDefined()
    expect(await session.acceptFile(MAIN)).toBe(false)
  })

  it('rejects everything and resets when the session ends', async () => {
    await run('openplc task add T1 --interval T#20ms')
    expect(await session.rejectAll()).toBe(true)
    expect(hasPendingAgentChanges(store.getState())).toBe(false)
    await run('openplc task add T2 --interval T#20ms')
    endAgentShellSession(store)
    expect(review().changeItems).toEqual([])
    expect(agentShellSession(store)).not.toBe(session)
  })

  it('keeps the pending changes when the project is saved under another path', async () => {
    await run('openplc task add T1 --interval T#20ms')
    await run(`sed -i 's/END_PROGRAM/x := 1;\\nEND_PROGRAM/' ${MAIN}`)
    store.getState().projectActions.updateMetaPath('/somewhere/else')
    await session.publish()
    expect(agentShellSession(store)).toBe(session)
    expect(review().changeItems).toHaveLength(1)
    expect(review().textChanges.map((change) => change.path)).toEqual([MAIN])
    expect(await session.acceptAll()).toBe(true)
    expect(tasks().map((task) => task.name)).toEqual(['T1'])
  })

  it('ends when the project closes, and runs and publishes nothing afterwards', async () => {
    await run('openplc task add T1 --interval T#20ms')
    expect(review().changeItems).toHaveLength(1)
    store.getState().sharedWorkspaceActions.clearStatesOnCloseProject()
    expect(review()).toMatchObject({ changeItems: [], textChanges: [], revision: 0, running: false })
    expect(agentShellSession(store)).not.toBe(session)

    const result = await session.run('openplc task add T2 --interval T#20ms')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('the project was closed')
    await session.publish()
    expect(await session.acceptAll()).toBe(false)
    expect(review()).toMatchObject({ changeItems: [], revision: 0, running: false })
    expect(tasks()).toEqual([])
  })

  it('does not let a command that ends after the project closed publish its changes', async () => {
    const running = session.run('openplc task add T1 --interval T#20ms')
    store.getState().sharedWorkspaceActions.clearStatesOnCloseProject()
    await running
    expect(review()).toMatchObject({ changeItems: [], revision: 0, running: false })
  })

  it('applies nothing more once the project closes during an accept of everything', async () => {
    await run('openplc task add T1 --interval T#20ms')
    await run('openplc task add T2 --interval T#20ms')
    await run('openplc task add T3 --interval T#20ms')
    const stop = store.subscribe(
      (state) => state.project.data.configurations.resource.tasks.length,
      (count) => {
        if (count === 1) endAgentShellSession(store)
      },
    )
    expect(await session.acceptAll()).toBe(false)
    stop()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(tasks().map((task) => task.name)).toEqual(['T1'])
    expect(review()).toMatchObject({ changeItems: [], error: null })
  })

  it('stops the running command when the chat asks, and stays usable', async () => {
    setTimeout(() => cancelAgentCommands(store), 50)
    const result = await session.run('sleep 3000')
    expect(result.exitCode).toBe(124)
    expect(result.stderr).toContain('the command was cancelled')
    expect(review().running).toBe(false)
    expect((await run('echo next')).stdout).toBe('next\n')
  })

  it('stops the running command when the project closes, so nothing waits behind it', async () => {
    const started = Date.now()
    const running = session.run('sleep 3000')
    const accepting = session.acceptAll()
    setTimeout(() => endAgentShellSession(store), 50)
    expect((await running).stderr).toContain('the project was closed')
    expect(await accepting).toBe(false)
    expect(Date.now() - started).toBeLessThan(5000)
  })

  it('keeps an open POU showing under its new name when its rename is accepted', async () => {
    openAgentChange(store, MAIN)
    store.getState().tabsActions.setSelectedTab('Main')
    await run('openplc pou rename Main Renamed')
    expect(await session.acceptAll()).toBe(true)
    expect(store.getState().tabs.map((tab) => tab.name)).toEqual(['Renamed'])
    expect(store.getState().selectedTab).toBe('Renamed')
    expect(store.getState().editor.meta.name).toBe('Renamed')
  })

  it('closes the tab of an open POU when its deletion is accepted, leaving the empty editor', async () => {
    openAgentChange(store, MAIN)
    await run('openplc pou delete Main')
    expect(await session.acceptAll()).toBe(true)
    expect(store.getState().tabs).toEqual([])
    expect(store.getState().editor.type).toBe('available')
  })
})
