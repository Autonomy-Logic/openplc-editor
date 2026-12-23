// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'
import { packDebugAddr } from '@root/frontend/utils/debug-parser'
import { encodeForceValue, getTypeSizeByName } from '@root/frontend/utils/variable-sizes'
import { type AgentConsentRequest, setAgentConsent } from '@root/middleware/shared/ports/agent-consent'
import {
  type AgentDebugger,
  type AgentDebugOutcome,
  type AgentDebugTarget,
  setAgentDebugger,
} from '@root/middleware/shared/ports/agent-debugger'
import type { DebugTreeNode, DebugVariableResult } from '@root/middleware/shared/ports/types'

import { AgentShell, STOPPED_EXIT_CODE } from '../agent-shell'
import { MAX_TRACE_SAMPLES, MAX_TRACE_VARIABLES } from '../commands/debug-command'
import { AgentOverlay } from '../overlay'

interface Leaf {
  key: string
  path: string
  type: string
  arrayIdx: number
  elemIdx: number
  initial: string
}

const LEAVES: Leaf[] = [
  { key: 'main:Start', path: 'INSTANCE0.START', type: 'BOOL', arrayIdx: 0, elemIdx: 0, initial: 'FALSE' },
  { key: 'main:Motor', path: 'INSTANCE0.MOTOR', type: 'BOOL', arrayIdx: 0, elemIdx: 1, initial: 'FALSE' },
  { key: 'main:Count', path: 'INSTANCE0.COUNT', type: 'INT', arrayIdx: 1, elemIdx: 0, initial: '7' },
  { key: 'main:Mode', path: 'INSTANCE0.MODE', type: 'INT', arrayIdx: 1, elemIdx: 1, initial: '1' },
  { key: 'main:TON0.Q', path: 'INSTANCE0.TON0.Q', type: 'BOOL', arrayIdx: 0, elemIdx: 2, initial: 'FALSE' },
  { key: 'main:TON0.ET', path: 'INSTANCE0.TON0.ET', type: 'TIME', arrayIdx: 2, elemIdx: 0, initial: 'T#250ms' },
  { key: 'main:Pump.Motor', path: 'INSTANCE0.PUMP.MOTOR', type: 'BOOL', arrayIdx: 0, elemIdx: 3, initial: 'TRUE' },
  { key: 'main:Levels[1]', path: 'INSTANCE0.LEVELS[1]', type: 'INT', arrayIdx: 1, elemIdx: 2, initial: '11' },
  { key: 'main:Levels[2]', path: 'INSTANCE0.LEVELS[2]', type: 'INT', arrayIdx: 1, elemIdx: 3, initial: '12' },
  { key: 'Config0:Limit', path: 'LIMIT', type: 'DINT', arrayIdx: 3, elemIdx: 0, initial: '100' },
  { key: 'main:_TMP_ADD1_OUT', path: 'INSTANCE0._TMP_ADD1_OUT', type: 'INT', arrayIdx: 1, elemIdx: 4, initial: '0' },
]

const indexOf = (key: string): number => {
  const leaf = LEAVES.find((each) => each.key === key)
  if (!leaf) throw new Error(`no leaf ${key}`)
  return packDebugAddr(leaf)
}

const MODE_NODE: DebugTreeNode = {
  name: 'Mode',
  fullPath: 'INSTANCE0.MODE',
  compositeKey: 'main:Mode',
  type: 'INT',
  isComplex: false,
  debugIndex: indexOf('main:Mode'),
  enumValues: [
    { name: 'Idle', value: 0 },
    { name: 'Run', value: 1 },
  ],
}

/** Puts an open debug session in the store, as the editor's debug session hook leaves it. */
function openSession(store: OpenPLCStore): void {
  const actions = store.getState().workspaceActions
  const indexes = new Map<string, number>()
  for (const leaf of LEAVES) indexes.set(leaf.key, packDebugAddr(leaf))
  for (const leaf of LEAVES) if (!indexes.has(leaf.path)) indexes.set(leaf.path, packDebugAddr(leaf))
  actions.setDebugCContent(
    JSON.stringify({
      version: 2,
      md5: 'abc',
      typeTags: {},
      arrays: [],
      leaves: LEAVES.map(({ path, type, arrayIdx, elemIdx }) => ({
        path,
        type,
        arrayIdx,
        elemIdx,
        size: getTypeSizeByName(type),
      })),
    }),
  )
  actions.setDebugVariableIndexes(indexes)
  actions.setDebugVariableTree(new Map([[MODE_NODE.compositeKey, MODE_NODE]]))
  actions.setDebuggerVisible(true)
}

interface Rig {
  store: OpenPLCStore
  shell: AgentShell
  target: AgentDebugTarget
  memory: Map<number, Uint8Array>
  calls: string[]
  asked: AgentConsentRequest[]
  consent: boolean
  opening: AgentDebugOutcome
  reading: (indexes: number[]) => Promise<DebugVariableResult>
  accepting: boolean
}

let rig: Rig

function typeAt(index: number): string {
  const leaf = LEAVES.find((each) => packDebugAddr(each) === index)
  if (!leaf) throw new Error(`no leaf at ${index}`)
  return leaf.type
}

function readMemory(indexes: number[]): DebugVariableResult {
  const data: number[] = []
  for (const index of indexes) data.push(...(rig.memory.get(index) ?? new Uint8Array(getTypeSizeByName(typeAt(index)))))
  return { success: true, tick: 1, lastIndex: indexes.length - 1, data }
}

function controls(): AgentDebugger {
  return {
    target: () => rig.target,
    open: () => {
      rig.calls.push('open')
      if (rig.opening.ok) openSession(rig.store)
      return Promise.resolve(rig.opening)
    },
    close: () => {
      rig.calls.push('close')
      rig.store.getState().workspaceActions.clearDebugState()
      return Promise.resolve({ ok: true })
    },
    setPlcState: (state) => {
      rig.calls.push(`plc ${state}`)
      rig.target = { ...rig.target, plcState: state }
      return Promise.resolve({ ok: true })
    },
    readVariables: (indexes) => rig.reading(indexes),
    force: (variable, value, high) => {
      rig.calls.push(`force ${variable.key}`)
      if (!rig.accepting) return Promise.resolve(false)
      rig.memory.set(variable.index, value)
      const forced = new Map(rig.store.getState().workspace.debugForcedVariables)
      forced.set(variable.key, high)
      rig.store.getState().workspaceActions.setDebugForcedVariables(forced)
      return Promise.resolve(true)
    },
    release: (variable) => {
      rig.calls.push(`release ${variable.key}`)
      if (!rig.accepting) return Promise.resolve(false)
      const forced = new Map(rig.store.getState().workspace.debugForcedVariables)
      forced.delete(variable.key)
      rig.store.getState().workspaceActions.setDebugForcedVariables(forced)
      return Promise.resolve(true)
    },
  }
}

const SIMULATOR: AgentDebugTarget = {
  board: 'OpenPLC Simulator',
  simulator: true,
  plcState: 'STOPPED',
  plcStateControl: false,
}
const DEVICE: AgentDebugTarget = { board: 'Arduino Mega', simulator: false, plcState: 'RUNNING', plcStateControl: true }

const run = (command: string) => rig.shell.run(command)

const forcedKeys = (): string[] => [...rig.store.getState().workspace.debugForcedVariables.keys()]

beforeEach(() => {
  const store = createTestStore()
  rig = {
    store,
    shell: new AgentShell(new AgentOverlay(store)),
    target: SIMULATOR,
    memory: new Map(LEAVES.map((leaf) => [packDebugAddr(leaf), encodeForceValue(leaf.initial, leaf.type)])),
    calls: [],
    asked: [],
    consent: true,
    opening: { ok: true },
    reading: (indexes) => Promise.resolve(readMemory(indexes)),
    accepting: true,
  }
  setAgentDebugger(controls())
  setAgentConsent((request) => {
    rig.asked.push(request)
    return Promise.resolve(rig.consent)
  })
})

afterEach(() => {
  setAgentDebugger(null)
  setAgentConsent(null)
})

describe('openplc debug: arguments', () => {
  it('lists its commands in the help', async () => {
    const help = await run('openplc help debug')
    expect(help.exitCode).toBe(0)
    for (const verb of ['open', 'close', 'status', 'list', 'read', 'trace', 'force', 'release', 'start', 'wait']) {
      expect(help.stdout).toContain(`openplc debug ${verb}`)
    }
  })

  it.each([
    ['openplc debug'],
    ['openplc debug bogus'],
    ['openplc debug open now'],
    ['openplc debug status --json'],
    ['openplc debug list a b'],
    ['openplc debug read'],
    ['openplc debug read --all'],
    ['openplc debug force Start'],
    ['openplc debug force Start TRUE FALSE'],
    ['openplc debug release'],
    ['openplc debug release --all Start'],
    ['openplc debug release --every Start'],
    ['openplc debug trace'],
    ['openplc debug trace Start --for T#1s --samples 3'],
    ['openplc debug trace Start --for soon'],
    ['openplc debug trace Start --samples 0'],
    ['openplc debug trace Start --samples 2.5'],
    ['openplc debug trace Start --every T#1ms'],
    ['openplc debug trace Start --changes yes'],
    ['openplc debug trace Start --fast'],
    ['openplc debug wait'],
    ['openplc debug wait 5'],
    ['openplc debug wait T#2m'],
  ])('answers %s with usage and exit code 2, session or not', async (command) => {
    const closed = await run(command)
    expect(closed.exitCode).toBe(2)
    expect(closed.stderr).toMatch(/^openplc debug: /)
    expect(closed.stdout).toBe('')
    openSession(rig.store)
    expect((await run(command)).exitCode).toBe(2)
    expect(rig.calls).toEqual([])
  })

  it('says it is unavailable where no workspace registered the debugger', async () => {
    setAgentDebugger(null)
    const result = await run('openplc debug status')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('unavailable')
  })

  it.each(['list', 'read Start', 'trace Start', 'force Start TRUE', 'release --all'])(
    'refuses %s while no session is open',
    async (command) => {
      const result = await run(`openplc debug ${command}`)
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toBe('openplc debug: no debug session is open; start one with openplc debug open\n')
    },
  )
})

describe('openplc debug open, close and status', () => {
  it('opens a session on the simulator without asking the user', async () => {
    const opened = await run('openplc debug open')
    expect(opened.stderr).toBe('')
    expect(opened.exitCode).toBe(0)
    expect(opened.stdout).toContain('Debug session open on OpenPLC Simulator (simulator): 11 variables')
    expect(rig.calls).toEqual(['open'])
    expect(rig.asked).toEqual([])
  })

  it('does not start a second session over an open one', async () => {
    await run('openplc debug open')
    const again = await run('openplc debug open')
    expect(again.exitCode).toBe(0)
    expect(again.stdout).toContain('already open')
    expect(rig.calls).toEqual(['open'])
  })

  it('refuses to open while changes of the agent wait for review, and says why', async () => {
    await run('openplc pou create Extra --type function-block --language st')
    const refused = await run('openplc debug open')
    expect(refused.exitCode).toBe(1)
    expect(refused.stderr).toContain('waiting for review')
    expect(rig.calls).toEqual([])
    expect((await run('openplc debug status')).stdout).toContain('Pending changes: waiting for review')
  })

  it('reports why the session did not start', async () => {
    rig.opening = { ok: false, reason: 'the project was not built for the simulator\nmain: undeclared X' }
    const failed = await run('openplc debug open')
    expect(failed.exitCode).toBe(1)
    expect(failed.stderr).toBe(
      'openplc debug: open failed: the project was not built for the simulator\nmain: undeclared X\n',
    )
  })

  it('asks the user before it opens a session on a real device', async () => {
    rig.target = DEVICE
    const opened = await run('openplc debug open')
    expect(opened.exitCode).toBe(0)
    expect(opened.stdout).toContain('Arduino Mega (real device)')
    expect(rig.asked).toHaveLength(1)
    expect(rig.asked[0].message).toContain('Arduino Mega')
    expect(rig.asked[0].confirmLabel).toBe('Start debugging')
  })

  it('does not open a real device when the user declines, and tells the agent not to retry', async () => {
    rig.target = DEVICE
    rig.consent = false
    const refused = await run('openplc debug open')
    expect(refused.exitCode).toBe(1)
    expect(refused.stderr).toContain('the user declined')
    expect(refused.stderr).toContain('Do not try again')
    expect(rig.calls).toEqual([])
  })

  it('does not open a real device where the user cannot be asked', async () => {
    rig.target = DEVICE
    setAgentConsent(null)
    const refused = await run('openplc debug open')
    expect(refused.exitCode).toBe(1)
    expect(refused.stderr).toContain("needs the user's confirmation")
    expect(rig.calls).toEqual([])
  })

  it('treats a consent dialog that fails as a refusal', async () => {
    rig.target = DEVICE
    setAgentConsent(() => Promise.reject(new Error('no window')))
    expect((await run('openplc debug open')).stderr).toContain('the user declined')
    expect(rig.calls).toEqual([])
  })

  it('reports target, session, PLC state and forced variables', async () => {
    expect((await run('openplc debug status')).stdout).toBe(
      'Target: OpenPLC Simulator (simulator)\nSession: closed\nPLC: STOPPED\n',
    )
    rig.target = { ...SIMULATOR, plcState: 'RUNNING' }
    await run('openplc debug open')
    await run('openplc debug force Start TRUE')
    expect((await run('openplc debug status')).stdout).toBe(
      'Target: OpenPLC Simulator (simulator)\nSession: open\nPLC: RUNNING\nVariables: 11\nForced:\n  main.Start = TRUE\n',
    )
  })

  it('releases every forced variable before it closes the session', async () => {
    await run('openplc debug open')
    await run('openplc debug force Start TRUE')
    await run('openplc debug force Count 3')
    rig.calls = []
    const closed = await run('openplc debug close')
    expect(closed.exitCode).toBe(0)
    expect(closed.stdout).toBe('Released main.Start, main.Count. Debug session closed and the simulator stopped.\n')
    expect(rig.calls).toEqual(['release main:Start', 'release main:Count', 'close'])
    expect((await run('openplc debug status')).stdout).toContain('Session: closed')
  })

  it('names the variables the target kept forced when it closes', async () => {
    await run('openplc debug open')
    await run('openplc debug force Start TRUE')
    rig.accepting = false
    const closed = await run('openplc debug close')
    expect(closed.stdout).toContain('STILL FORCED on the target: main.Start')
    expect(closed.stderr).toContain('could not be released')
  })

  it('has nothing to close when no session is open', async () => {
    const closed = await run('openplc debug close')
    expect(closed).toMatchObject({ exitCode: 0, stdout: 'No debug session is open.\n' })
    expect(rig.calls).toEqual([])
  })

  it('leaves the PLC of a real device alone when it closes', async () => {
    rig.target = DEVICE
    await run('openplc debug open')
    expect((await run('openplc debug close')).stdout).toBe('Debug session closed; the PLC keeps its state.\n')
    expect(rig.asked).toHaveLength(1)
  })
})

describe('openplc debug read and list', () => {
  beforeEach(() => openSession(rig.store))

  it('reads variables by program path, by short path and by global name', async () => {
    const read = await run('openplc debug read main.Start Count main:TON0.ET limit Config0.Limit')
    expect(read.stderr).toBe('')
    expect(read.stdout).toBe(
      [
        'main.Start     BOOL  FALSE',
        'main.Count     INT   7',
        'main.TON0.ET   TIME  250ms',
        'Config0.Limit  DINT  100',
        '',
      ].join('\n'),
    )
  })

  it('reads every member of a block instance or an array', async () => {
    expect((await run('openplc debug read main.TON0')).stdout).toBe(
      'main.TON0.Q   BOOL  FALSE\nmain.TON0.ET  TIME  250ms\n',
    )
    expect((await run('openplc debug read Levels')).stdout).toBe('main.Levels[1]  INT  11\nmain.Levels[2]  INT  12\n')
    expect((await run('openplc debug read "Levels[2]"')).stdout).toBe('main.Levels[2]  INT  12\n')
  })

  it('reads a variable by the path the compiler gave it', async () => {
    expect((await run('openplc debug read INSTANCE0.PUMP.MOTOR')).stdout).toBe('main.Pump.Motor  BOOL  TRUE\n')
  })

  it('shows an enumerated value by its member name', async () => {
    expect((await run('openplc debug read Mode')).stdout).toBe('main.Mode  INT  Run\n')
  })

  it('takes a short path as the variable nearest the root', async () => {
    expect((await run('openplc debug read Motor')).stdout).toBe('main.Motor  BOOL  FALSE\n')
    expect((await run('openplc debug read Pump.Motor')).stdout).toBe('main.Pump.Motor  BOOL  TRUE\n')
  })

  it('lists near matches for a path the session does not have', async () => {
    const unknown = await run('openplc debug read main.Moto')
    expect(unknown.exitCode).toBe(1)
    expect(unknown.stderr).toBe(
      "openplc debug: no variable 'main.Moto' in this session; near matches: main.Motor, main.Pump.Motor\n",
    )
    expect((await run('openplc debug read Cuont')).stderr).toContain('near matches: main.Count')
    expect((await run('openplc debug read Zzzzzzzz')).stderr).toContain('list them with openplc debug list')
  })

  it('reports a target that stops answering', async () => {
    rig.reading = () => Promise.resolve({ success: false, error: 'Request timeout' })
    const read = await run('openplc debug read Start')
    expect(read.exitCode).toBe(1)
    expect(read.stderr).toContain('read failed: Request timeout')
  })

  it('reports a reply with no data, and never throws when the port does', async () => {
    rig.reading = () => Promise.resolve({ success: true, lastIndex: 0, data: [] })
    expect((await run('openplc debug read Start')).stderr).toContain('returned no data')
    rig.reading = () => Promise.reject(new Error('socket closed'))
    expect(await run('openplc debug read Start')).toMatchObject({
      exitCode: 1,
      stderr: 'openplc debug: failed: socket closed\n',
    })
  })

  it('asks again with a smaller batch when the target runs out of memory', async () => {
    const sizes: number[] = []
    rig.reading = (indexes) => {
      sizes.push(indexes.length)
      return Promise.resolve(
        indexes.length > 2 ? { success: false, error: 'ERROR_OUT_OF_MEMORY' } : readMemory(indexes),
      )
    }
    const read = await run('openplc debug read Start Motor Count Mode Limit')
    expect(read.exitCode).toBe(0)
    expect(read.stdout.trimEnd().split('\n')).toHaveLength(5)
    expect(sizes).toEqual([5, 2, 2, 1])
  })

  it('reads on from where a short reply stopped', async () => {
    rig.reading = (indexes) => Promise.resolve({ ...readMemory(indexes.slice(0, 1)), lastIndex: 0 })
    expect((await run('openplc debug read Start Motor')).stdout).toBe(
      'main.Start  BOOL  FALSE\nmain.Motor  BOOL  FALSE\n',
    )
  })

  it('lists the variables of the session, without the ones the compiler made', async () => {
    const listed = await run('openplc debug list')
    expect(listed.stdout).toContain('main.Start')
    expect(listed.stdout).toContain('Config0.Limit')
    expect(listed.stdout).not.toContain('_TMP_')
    expect(listed.stdout).not.toContain('INSTANCE0')
    expect((await run('openplc debug list ton0')).stdout).toBe('main.TON0.Q   BOOL\nmain.TON0.ET  TIME\n')
    expect((await run('openplc debug list nothing')).exitCode).toBe(1)
  })

  it('lists by the path read takes too, the instance path included', async () => {
    expect((await run('openplc debug list instance0.pump')).stdout).toBe('main.Pump.Motor  BOOL\n')
  })
})

describe('openplc debug force and release', () => {
  beforeEach(() => openSession(rig.store))

  it('forces a variable on the simulator without asking, and reads it back', async () => {
    const forced = await run('openplc debug force Start TRUE')
    expect(forced.exitCode).toBe(0)
    expect(forced.stdout).toBe(
      'Forced main.Start (BOOL) to TRUE. It reads TRUE now. Release it with openplc debug release.\n',
    )
    expect(rig.asked).toEqual([])
    expect(forcedKeys()).toEqual(['main:Start'])
    expect((await run('openplc debug read Start')).stdout).toBe('main.Start  BOOL  TRUE  (forced)\n')
  })

  it('forces numbers, durations and enumeration members', async () => {
    await run('openplc debug force Count -12')
    await run('openplc debug force TON0.ET T#3s')
    await run('openplc debug force Mode Idle')
    expect((await run('openplc debug read Count TON0.ET Mode')).stdout).toBe(
      [
        'main.Count    INT   -12  (forced)',
        'main.TON0.ET  TIME  3s  (forced)',
        'main.Mode     INT   Idle  (forced)',
        '',
      ].join('\n'),
    )
  })

  it('refuses a value the type cannot hold, with exit code 2', async () => {
    const refused = await run('openplc debug force Start maybe')
    expect(refused.exitCode).toBe(2)
    expect(refused.stderr).toContain('main.Start is BOOL')
    expect((await run('openplc debug force Mode Sideways')).stderr).toContain('Expected one of: Idle, Run')
    expect(rig.calls).toEqual([])
  })

  it('forces one variable at a time', async () => {
    const refused = await run('openplc debug force TON0 TRUE')
    expect(refused.exitCode).toBe(1)
    expect(refused.stderr).toContain('has 2 members')
    expect((await run('openplc debug force Nope 1')).exitCode).toBe(1)
    expect(rig.calls).toEqual([])
  })

  it('reports a force the target does not accept', async () => {
    rig.accepting = false
    const refused = await run('openplc debug force Start TRUE')
    expect(refused.exitCode).toBe(1)
    expect(refused.stderr).toContain('did not accept the force of main.Start')
  })

  it('asks the user for every force on a real device', async () => {
    rig.target = DEVICE
    await run('openplc debug force Start TRUE')
    await run('openplc debug force Count 3')
    expect(rig.asked.map((request) => request.confirmLabel)).toEqual(['Force', 'Force'])
    expect(rig.asked[0].message).toContain('force main.Start (BOOL) to TRUE on Arduino Mega')
    expect(forcedKeys()).toEqual(['main:Start', 'main:Count'])
  })

  it('does not force on a real device when the user declines', async () => {
    rig.target = DEVICE
    rig.consent = false
    const refused = await run('openplc debug force Start TRUE')
    expect(refused.exitCode).toBe(1)
    expect(refused.stderr).toContain('the user declined: forcing main.Start was not done. Do not try again')
    expect(rig.calls).toEqual([])
    expect(forcedKeys()).toEqual([])
  })

  it('reads, traces, lists and releases on a real device without asking', async () => {
    rig.target = DEVICE
    await run('openplc debug force Start TRUE')
    rig.asked = []
    await run('openplc debug read Start')
    await run('openplc debug trace Start --samples 1')
    await run('openplc debug list')
    await run('openplc debug status')
    expect((await run('openplc debug release Start')).stdout).toBe('Released main.Start.\n')
    expect(rig.asked).toEqual([])
  })

  it('releases one variable, several, or all of them', async () => {
    await run('openplc debug force Start TRUE')
    await run('openplc debug force Count 3')
    await run('openplc debug force Mode Idle')
    expect((await run('openplc debug release Start')).stdout).toBe('Released main.Start.\n')
    expect(forcedKeys()).toEqual(['main:Count', 'main:Mode'])
    expect((await run('openplc debug release --all')).stdout).toBe('Released main.Count, main.Mode.\n')
    expect(forcedKeys()).toEqual([])
    expect((await run('openplc debug release --all')).stdout).toBe('Nothing was forced.\n')
  })

  it('releases a variable the user forced under another key', async () => {
    rig.store.getState().workspaceActions.setDebugForcedVariables(new Map([['LIMIT', true]]))
    rig.calls = []
    expect((await run('openplc debug release Config0.Limit')).exitCode).toBe(0)
    expect(rig.calls).toEqual(['release LIMIT'])
  })

  it('reports a variable the target does not release', async () => {
    await run('openplc debug force Start TRUE')
    rig.accepting = false
    expect((await run('openplc debug release Start')).stderr).toContain('did not release: main.Start')
    expect((await run('openplc debug release --all')).stderr).toContain('did not release: main.Start')
    expect((await run('openplc debug release Nope')).exitCode).toBe(1)
  })
})

describe('openplc debug trace and wait', () => {
  beforeEach(() => openSession(rig.store))

  const rowsOf = (stdout: string): string[][] =>
    stdout
      .trimEnd()
      .split('\n')
      .map((line) => line.trim().split(/\s+/))

  it('samples the variables the number of times asked', async () => {
    let scans = 0
    rig.reading = (indexes) => {
      rig.memory.set(indexOf('main:Count'), encodeForceValue(String(scans++), 'INT'))
      return Promise.resolve(readMemory(indexes))
    }
    const traced = await run('openplc debug trace Count Start --samples 4 --every T#10ms')
    expect(traced.exitCode).toBe(0)
    const rows = rowsOf(traced.stdout)
    expect(rows[0]).toEqual(['t_ms', 'main.Count', 'main.Start'])
    expect(rows.slice(1).map((row) => row.slice(1))).toEqual([
      ['0', 'FALSE'],
      ['1', 'FALSE'],
      ['2', 'FALSE'],
      ['3', 'FALSE'],
    ])
    const times = rows.slice(1).map((row) => Number(row[0]))
    expect(times[0]).toBeLessThan(10)
    expect(times[3]).toBeGreaterThanOrEqual(30)
  })

  it('takes the number of samples from --for and --every', async () => {
    const traced = await run('openplc debug trace Start --for T#40ms --every T#10ms')
    expect(rowsOf(traced.stdout)).toHaveLength(6)
  })

  it('keeps only the rows where a value changed, and the last, with --changes', async () => {
    let reads = 0
    rig.reading = (indexes) => {
      reads += 1
      rig.memory.set(indexOf('main:Motor'), encodeForceValue(reads >= 3 ? 'TRUE' : 'FALSE', 'BOOL'))
      return Promise.resolve(readMemory(indexes))
    }
    const traced = await run('openplc debug trace Motor --samples 6 --every T#10ms --changes')
    const rows = rowsOf(traced.stdout.split('\n(')[0])
    expect(rows.slice(1).map((row) => row[1])).toEqual(['FALSE', 'TRUE', 'TRUE'])
    expect(traced.stdout).toContain('(6 samples; rows where a value changed, and the last)')
  })

  it('bounds the rows, the duration and the variables of a trace', async () => {
    const tooMany = await run(`openplc debug trace Start --samples ${MAX_TRACE_SAMPLES + 1}`)
    expect(tooMany.exitCode).toBe(2)
    expect(tooMany.stderr).toContain(`at most ${MAX_TRACE_SAMPLES}`)
    expect((await run('openplc debug trace Start --for T#30s --every T#100ms')).stderr).toContain('301 samples')
    expect((await run('openplc debug trace Start --for T#61s --every T#1s')).exitCode).toBe(2)
    expect((await run('openplc debug trace Start --samples 100 --every T#10s')).stderr).toContain('at most T#60s')
    const wide = await run('openplc debug trace main')
    expect(wide.exitCode).toBe(1)
    expect(wide.stderr).toContain(`at most ${MAX_TRACE_VARIABLES}`)
    expect(rig.calls).toEqual([])
  })

  it('prints what it sampled when the target drops out mid trace', async () => {
    let reads = 0
    rig.reading = (indexes) =>
      Promise.resolve(++reads > 2 ? { success: false, error: 'Request timeout' } : readMemory(indexes))
    const traced = await run('openplc debug trace Start --samples 5 --every T#10ms')
    expect(traced.exitCode).toBe(0)
    expect(rowsOf(traced.stdout)).toHaveLength(3)
    expect(traced.stderr).toContain('the trace stopped after 2 samples: Request timeout')
  })

  it('fails a trace that sampled nothing, and one of an unknown variable', async () => {
    rig.reading = () => Promise.resolve({ success: false, error: 'Request timeout' })
    expect(await run('openplc debug trace Start --samples 2 --every T#10ms')).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining('trace failed: Request timeout'),
    })
    expect((await run('openplc debug trace Nope')).exitCode).toBe(1)
  })

  it('waits the time asked, with or without a session', async () => {
    const started = Date.now()
    expect((await run('openplc debug wait T#40ms')).stdout).toBe('Waited 40 ms.\n')
    expect(Date.now() - started).toBeGreaterThanOrEqual(35)
    rig.store.getState().workspaceActions.clearDebugState()
    expect((await run('openplc debug wait 20ms')).exitCode).toBe(0)
  })
})

describe('openplc debug start and stop', () => {
  it('starts and stops the simulator as open and close do', async () => {
    const started = await run('openplc debug start')
    expect(started.stdout).toContain('Debug session open on OpenPLC Simulator')
    const stopped = await run('openplc debug stop')
    expect(stopped.stdout).toBe('Debug session closed and the simulator stopped.\n')
    expect(rig.calls).toEqual(['open', 'close'])
    expect(rig.asked).toEqual([])
  })

  it('asks the user before it stops or starts the PLC of a real device', async () => {
    rig.target = DEVICE
    expect((await run('openplc debug stop')).stdout).toBe('The PLC program is stopped.\n')
    expect((await run('openplc debug start')).stdout).toBe('The PLC program is running.\n')
    expect(rig.calls).toEqual(['plc STOPPED', 'plc RUNNING'])
    expect(rig.asked.map((request) => request.confirmLabel)).toEqual(['Stop PLC', 'Start PLC'])
  })

  it('leaves the PLC alone when the user declines', async () => {
    rig.target = DEVICE
    rig.consent = false
    const refused = await run('openplc debug stop')
    expect(refused.exitCode).toBe(1)
    expect(refused.stderr).toContain('the user declined: stopping the PLC was not done')
    expect((await run('openplc debug start')).stderr).toContain('starting the PLC was not done')
    expect(rig.calls).toEqual([])
  })

  it('reports a target with no start and stop, and a request the target refuses', async () => {
    rig.target = { ...DEVICE, plcStateControl: false }
    expect((await run('openplc debug stop')).stderr).toContain('has no start and stop from the editor')
    expect(rig.asked).toEqual([])
    rig.target = DEVICE
    setAgentDebugger({ ...controls(), setPlcState: () => Promise.resolve({ ok: false, reason: 'switch in STOP' }) })
    expect((await run('openplc debug start')).stderr).toBe('openplc debug: start failed: switch in STOP\n')
  })
})

describe('a cancelled openplc debug command', () => {
  const soon = (task: () => void, ms = 50): void => void setTimeout(task, ms)
  const settle = (ms = 150): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

  it('forces nothing when it is cancelled while the user is asked, and closes the question', async () => {
    rig.target = DEVICE
    openSession(rig.store)
    let answer: (allowed: boolean) => void = () => undefined
    setAgentConsent((request) => {
      rig.asked.push(request)
      return new Promise<boolean>((resolve) => (answer = resolve))
    })
    soon(() => rig.shell.cancel())
    const result = await run('openplc debug force Start TRUE')
    expect(result.exitCode).toBe(STOPPED_EXIT_CODE)
    expect(result.stderr).toContain('the command was cancelled')
    expect(rig.asked).toHaveLength(1)
    expect(rig.asked[0].signal?.aborted).toBe(true)
    answer(true)
    await settle()
    expect(rig.calls).toEqual([])
    expect(forcedKeys()).toEqual([])
  })

  it('stops polling when a trace is cancelled', async () => {
    openSession(rig.store)
    let reads = 0
    rig.reading = (indexes) => {
      reads += 1
      return Promise.resolve(readMemory(indexes))
    }
    const started = Date.now()
    soon(() => rig.shell.cancel(), 120)
    const result = await run('openplc debug trace Start --samples 100 --every T#50ms')
    expect(result.exitCode).toBe(STOPPED_EXIT_CODE)
    expect(Date.now() - started).toBeLessThan(2000)
    const afterCancel = reads
    expect(afterCancel).toBeGreaterThan(0)
    await settle(300)
    expect(reads).toBe(afterCancel)
  })

  it('ends a wait at once when it is cancelled', async () => {
    const started = Date.now()
    soon(() => rig.shell.cancel())
    const result = await run('openplc debug wait T#30s')
    expect(result.exitCode).toBe(STOPPED_EXIT_CODE)
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('does nothing further with a session that comes up after the open was cancelled', async () => {
    let finish: () => void = () => undefined
    let signal: AbortSignal | undefined
    setAgentDebugger({
      ...controls(),
      open: (given) => {
        rig.calls.push('open')
        signal = given
        return new Promise<AgentDebugOutcome>((resolve) => (finish = () => resolve({ ok: true })))
      },
    })
    soon(() => rig.shell.cancel())
    const result = await run('openplc debug open')
    expect(result.exitCode).toBe(STOPPED_EXIT_CODE)
    expect(signal?.aborted).toBe(true)
    finish()
    await settle()
    expect(rig.calls).toEqual(['open'])
    expect((await run('echo next')).stdout).toBe('next\n')
  })

  it('leaves the PLC alone when a stop is cancelled while the user is asked, whatever the user answers later', async () => {
    openSession(rig.store)
    await run('openplc debug force Start TRUE')
    rig.target = DEVICE
    let answer: (allowed: boolean) => void = () => undefined
    setAgentConsent((request) => {
      rig.asked.push(request)
      return new Promise<boolean>((resolve) => (answer = resolve))
    })
    soon(() => rig.shell.cancel())
    const result = await run('openplc debug stop')
    expect(result.exitCode).toBe(STOPPED_EXIT_CODE)
    answer(true)
    await settle()
    expect(rig.calls).toEqual(['force main:Start'])
    expect(rig.target.plcState).toBe('RUNNING')
  })
})
