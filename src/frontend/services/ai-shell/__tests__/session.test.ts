// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { hasPendingAgentChanges } from '@root/frontend/store/slices/ai-shell'
import { createTestStore } from '@root/frontend/store/testing'

import { AGENT_REVIEW_TAB, agentShellSession, AgentShellSession, endAgentShellSession } from '../session'

const MAIN = 'pous/programs/Main.st'

let store: OpenPLCStore
let session: AgentShellSession

async function run(command: string) {
  const result = await session.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result
}

const review = () => store.getState().aiShell

beforeEach(async () => {
  store = createTestStore()
  session = agentShellSession(store)
  await run('openplc pou create Main --type program --language st')
  await session.acceptAll()
})

afterEach(() => endAgentShellSession(store))

describe('agent shell session', () => {
  it('publishes changes when a command ends and opens the review tab', async () => {
    expect(hasPendingAgentChanges(store.getState())).toBe(false)
    await run(`sed -i 's/END_VAR/  speedSetpoint : INT;\\nEND_VAR/' ${MAIN}`)
    expect(review().textChanges.map((change) => change.path)).toEqual([MAIN])
    expect(review().running).toBe(false)
    expect(store.getState().tabs.some((tab) => tab.name === AGENT_REVIEW_TAB)).toBe(true)
    expect(hasPendingAgentChanges(store.getState())).toBe(true)
  })

  it('accepts one hunk and leaves the other pending', async () => {
    const original = (await run(`cat ${MAIN}`)).stdout
    const edited = original.replace('END_VAR', '  a : INT;\nEND_VAR').replace(/END_PROGRAM/, 'a := 1;\nEND_PROGRAM')
    await run(`cat > ${MAIN} <<'EOF'\n${edited.endsWith('\n') ? edited : `${edited}\n`}EOF`)
    const [change] = review().textChanges
    const hunks = AgentShellSession.hunks(change.live, change.agent)
    expect(hunks.length).toBeGreaterThan(1)
    expect(await session.acceptHunk(MAIN, 0)).toBe(true)
    const [left] = review().textChanges
    expect(AgentShellSession.hunks(left.live, left.agent).length).toBe(hunks.length - 1)
  })

  it('rejects one hunk and refuses a stale hunk index', async () => {
    await run(`sed -i 's/END_VAR/  d : INT;\\nEND_VAR/' ${MAIN}`)
    const [change] = review().textChanges
    const count = AgentShellSession.hunks(change.live, change.agent).length
    expect(await session.rejectHunk(MAIN, 0)).toBe(true)
    expect(
      review().textChanges.length === 0 ||
        AgentShellSession.hunks(review().textChanges[0].live, review().textChanges[0].agent).length === count - 1,
    ).toBe(true)
    expect(await session.acceptHunk(MAIN, 99)).toBe(false)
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
    expect(await session.rejectItem(second.id)).toBe(true)
    expect(await session.acceptItem(first.id)).toBe(true)
    expect(review().changeItems).toEqual([])
    expect(review().error).toBeNull()
    expect(await session.acceptItem('missing')).toBe(false)
    expect(review().error).not.toBeNull()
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
})
