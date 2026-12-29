// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { hasPendingAgentChanges } from '@root/frontend/store/slices/ai-shell'
import { createTestStore } from '@root/frontend/store/testing'

import { agentShellSession, type AgentShellSession, endAgentShellSession, REVIEW_LOCKED } from '../session'

const MAIN = 'pous/programs/Main.st'
const BELT = 'pous/programs/Belt.ld'

const BELT_FILE = (rungs: string[]) => `PROGRAM Belt
  VAR
    Start : BOOL;
    Stop : BOOL;
    Motor : BOOL;
    Jog : BOOL;
  END_VAR

${rungs.join('\n')}
END_PROGRAM
`

let store: OpenPLCStore
let session: AgentShellSession

async function run(command: string) {
  const result = await session.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result
}

/** Everything a review action could change in the open project. */
const projectSnapshot = () =>
  JSON.stringify({
    data: store.getState().project.data,
    ladderFlows: store.getState().ladderFlows,
    fbdFlows: store.getState().fbdFlows,
  })

const pendingSnapshot = () => {
  const { textChanges, changeItems } = store.getState().aiShell
  return JSON.stringify({ textChanges, changeItems })
}

/** Every review action the session offers, on each kind of pending change. */
function everyReviewAction(): Array<[string, () => Promise<boolean>]> {
  const [item] = store.getState().aiShell.changeItems
  return [
    ['accept a body hunk', () => session.acceptBodyHunk('Main', 0)],
    ['reject a body hunk', () => session.rejectBodyHunk('Main', 0)],
    ['accept a rung', () => session.acceptRung(BELT, 'seal')],
    ['reject a rung', () => session.rejectRung(BELT, 'seal')],
    ['accept a file', () => session.acceptFile(MAIN)],
    ['reject a file', () => session.rejectFile(MAIN)],
    ['accept a command', () => session.acceptItem(item.id)],
    ['reject a command', () => session.rejectItem(item.id)],
    ['accept everything', () => session.acceptAll()],
    ['reject everything', () => session.rejectAll()],
    ['dismiss failures', () => session.dismissFailures()],
  ]
}

beforeEach(async () => {
  store = createTestStore()
  session = agentShellSession(store)
  await run('openplc pou create Main --type program --language st')
  await run('openplc pou create Belt --type program --language ld')
  await session.acceptAll()
  await run(`cat > ${BELT} <<'EOF'\n${BELT_FILE(['RUNG seal', '  Start & !Stop -> Motor;'])}EOF`)
  await run(`sed -i 's/END_PROGRAM/x := 1;\\ny := 2;\\nEND_PROGRAM/' ${MAIN}`)
  await session.acceptAll()
  await run(`cat > ${BELT} <<'EOF'\n${BELT_FILE(['RUNG seal', '  (Start | Motor | Jog) & !Stop -> Motor;'])}EOF`)
  await run(`sed -i 's/^x := 1;$/x := 10;/' ${MAIN}`)
  await run('openplc task add Fast --interval T#10ms')
})

afterEach(() => endAgentShellSession(store))

describe('agent changes while the debugger is open', () => {
  it('has a change of each kind pending to act on', () => {
    expect(
      store
        .getState()
        .aiShell.textChanges.map((change) => change.path)
        .sort(),
    ).toEqual([BELT, MAIN])
    expect(session.bodyHunks('Main')).toHaveLength(1)
    expect(store.getState().aiShell.changeItems).toHaveLength(1)
  })

  it('refuses every accept and reject, leaving the project and the pending changes untouched', async () => {
    const project = projectSnapshot()
    const pending = pendingSnapshot()
    store.getState().workspaceActions.setDebuggerVisible(true)

    for (const [name, action] of everyReviewAction()) {
      expect([name, await action()]).toEqual([name, false])
      expect(store.getState().aiShell.error).toBe(REVIEW_LOCKED)
      expect(projectSnapshot()).toBe(project)
      expect(pendingSnapshot()).toBe(pending)
    }
    expect(hasPendingAgentChanges(store.getState())).toBe(true)
  })

  it('refuses an accept that was queued behind a command and runs once the debugger is open', async () => {
    const project = projectSnapshot()
    const command = session.run('sleep 0.05')
    const accepted = session.acceptAll()
    store.getState().workspaceActions.setDebuggerVisible(true)
    await command
    expect(await accepted).toBe(false)
    expect(projectSnapshot()).toBe(project)
  })

  it('accepts again once the debugger closes', async () => {
    store.getState().workspaceActions.setDebuggerVisible(true)
    expect(await session.acceptAll()).toBe(false)
    store.getState().workspaceActions.clearDebugState()

    expect(await session.acceptAll()).toBe(true)
    expect(store.getState().aiShell.error).toBeNull()
    expect(hasPendingAgentChanges(store.getState())).toBe(false)
    expect(store.getState().project.data.configurations.resource.tasks.map((task) => task.name)).toEqual(['Fast'])
    const main = store.getState().project.data.pous.find((pou) => pou.name === 'Main')
    expect(main?.body.value).toContain('x := 10;')
  })
})
