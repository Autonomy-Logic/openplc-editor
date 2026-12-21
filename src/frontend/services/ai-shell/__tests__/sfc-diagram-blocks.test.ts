// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'
import { placedBlockVariant } from '@root/frontend/utils/graphical/block-definition'

import { listProjectFiles } from '../../save-actions'
import { agentShellSession, AgentShellSession, endAgentShellSession } from '../session'

const DIR = 'pous/programs/Seq'
const CTL = 'pous/function-blocks/Ctl.st'

const ctl = (inputs: readonly string[]) =>
  [
    'FUNCTION_BLOCK Ctl',
    '  VAR_INPUT',
    ...inputs.map((input) => `    ${input} : BOOL;`),
    '  END_VAR',
    '  VAR_OUTPUT',
    '    Q : BOOL;',
    '  END_VAR',
    '',
    `Q := ${inputs.join(' AND ')};`,
    'END_FUNCTION_BLOCK',
  ].join('\n')

const CHART = [
  'PROGRAM Seq',
  '  VAR',
  '    Init : SFC_STEP := (_X := TRUE, _FIRST := TRUE);',
  '    _Mixing : SFC_ACTION;',
  '    Hold : BOOL;',
  '    Stop : BOOL;',
  '    Pump : BOOL;',
  '    C1 : Ctl;',
  '  END_VAR',
  '',
  'INITIAL_STEP Init',
  '  N Mixing()',
  'TRANSITION TankFull()',
  'JUMP Init',
  '',
  'END_PROGRAM',
].join('\n')

const block = (kind: 'ACTION' | 'TRANSITION', name: string, body: string) =>
  [`{attribute 'sfc_parent' := 'Seq'}`, `${kind} ${name}`, '', body, '', `END_${kind}`].join('\n')

let store: OpenPLCStore
let session: AgentShellSession

async function run(command: string) {
  const result = await session.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result
}

const write = (path: string, content: string) => session.run(`cat > ${path} <<'EOF'\n${content}\nEOF`)

const savedFile = (path: string): string => listProjectFiles(store).find((spec) => spec.path === path)?.content ?? ''

beforeEach(async () => {
  store = createTestStore()
  session = agentShellSession(store)
  await run('openplc pou create Ctl --type function-block --language st')
  await write(CTL, ctl(['A', 'B']))
  await run('openplc pou create Seq --type program --language sfc')
  await run('openplc sfc transition create Seq TankFull --language ld')
  await run('openplc sfc action create Seq Mixing --language fbd')
  expect((await write(`${DIR}/Seq.sfc`, CHART)).stderr).toBe('')
  expect(await session.acceptAll()).toBe(true)
})

afterEach(() => endAgentShellSession(store))

describe('Ladder and FBD action and transition blocks', () => {
  it('reads and writes a Ladder transition block in its text form, saved as the diagram', async () => {
    const path = `${DIR}/TankFull.ld`
    const result = await write(path, block('TRANSITION', 'TankFull', 'RUNG r1\n  Hold & !Stop -> TankFull;'))
    expect(result.stderr).toBe('')
    expect((await run(`cat ${path}`)).stdout).toBe(
      `${block('TRANSITION', 'TankFull', 'RUNG r1\n  Hold & !Stop -> TankFull;')}`,
    )
    expect(savedFile(path)).not.toContain('Hold')
    expect(await session.acceptAll()).toBe(true)
    const saved = savedFile(path)
    expect(saved).toMatch(/^\{attribute 'sfc_parent' := 'Seq'\}\nTRANSITION TankFull\n/)
    expect(saved).toContain('"Hold"')
    expect(store.getState().ladderFlows.find((flow) => flow.name === 'TankFull')?.rungs).toHaveLength(1)
  })

  it('refuses a Ladder error with the line of the file', async () => {
    const result = await write(`${DIR}/TankFull.ld`, block('TRANSITION', 'TankFull', 'RUNG r1\n  Hold -> TankFull'))
    expect(result.stderr).toMatch(/line 5, column \d+:/)
    expect(result.exitCode).toBe(1)
  })

  it('writes an FBD action block, and checks its layout like an FBD POU', async () => {
    const path = `${DIR}/Mixing.fbd`
    const result = await write(path, block('ACTION', 'Mixing', '@i = IN Hold\n@o = OUT Pump := @i'))
    expect(result.stderr).toBe('')
    expect((await run(`cat ${path}`)).stdout).toMatch(/@o = OUT Pump := Hold AT \d+,\d+ AT \d+,\d+/)
    const check = await run('openplc pou check Mixing')
    expect(check.stdout).toContain('FBD Mixing: 2 elements, 1 wires')
    expect(check.stdout).toContain('result: no layout problem')
    const moved = await run('openplc pou move Mixing @o --by 2,0')
    expect(moved.stdout).toContain('pending review')
    expect(savedFile(path)).not.toContain('"Pump"')
    expect(await session.acceptAll()).toBe(true)
    expect(savedFile(path)).toMatch(/^\{attribute 'sfc_parent' := 'Seq'\}\nACTION Mixing\n/)
    expect(store.getState().fbdFlows.find((flow) => flow.name === 'Mixing')?.rung.nodes).toHaveLength(2)
  })

  it('updates a function block used in an FBD action block when its pins change', async () => {
    const path = `${DIR}/Mixing.fbd`
    const body = '@c1 = C1:Ctl(A := Hold, B := Stop)\n@o = OUT Pump := @c1.Q'
    expect((await write(path, block('ACTION', 'Mixing', body))).stderr).toBe('')
    expect(await session.acceptAll()).toBe(true)
    const changed = await write(CTL, ctl(['A', 'B', 'C']))
    expect(changed.exitCode).toBe(0)
    expect(changed.stderr).toContain(`${path} changed: 1 block(s) of Ctl updated to its new pins`)
    expect((await run(`cat ${path}`)).stdout).toMatch(/^\{attribute 'sfc_parent' := 'Seq'\}\nACTION Mixing\n/)
    expect(await session.acceptAll()).toBe(true)
    const node = store
      .getState()
      .fbdFlows.find((flow) => flow.name === 'Mixing')
      ?.rung.nodes.find((candidate) => candidate.type === 'block')
    expect((placedBlockVariant(node?.data)?.variables ?? []).map((pin) => pin.name)).toContain('C')
  })
})
