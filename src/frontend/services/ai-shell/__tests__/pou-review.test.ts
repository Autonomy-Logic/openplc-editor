// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'

import { ladderSections, pouOfPath, withRungFrom } from '../pou-review'
import { agentShellSession, AgentShellSession, endAgentShellSession } from '../session'

const LADDER = 'pous/programs/Belt.ld'
const DIAGRAM = 'pous/programs/Mixer.fbd'

const LADDER_VARS = `  VAR
    Start : BOOL;
    Stop : BOOL;
    Motor : BOOL;
    Jog : BOOL;
    Reset : BOOL;
    Clear : BOOL;
    Done : BOOL;
    Alarm : BOOL;
    C0 : CTU;
  END_VAR`

const RUNGS = [
  'RUNG seal "start and stop"',
  '  (Start | Motor) & !Stop -> Motor;',
  'RUNG count',
  '  Motor & C0:CTU(R := {(Reset | Clear)}, PV := 10) -> Done;',
  'RUNG alarm',
  '  Done & !Motor -> Alarm;',
]

const FBD_VARS = `  VAR
    Start : BOOL;
    Reset : BOOL;
    Stop : BOOL;
    Lamp : BOOL;
    Count : INT;
    T0 : TON;
    C0 : CTU;
  END_VAR`

const ELEMENTS = [
  '@t0 = T0:TON(IN := Start, PT := T#2s)',
  '@c0 = C0:CTU(CU := @t0.Q, R := Reset, PV := 5)',
  '@lamp = OUT Lamp := @c0.Q',
  '@count = OUT Count := @c0.CV',
]

const ladderFile = (rungs: string[], declarations = LADDER_VARS) =>
  `PROGRAM Belt\n${declarations}\n\n${rungs.join('\n')}\nEND_PROGRAM\n`

let store: OpenPLCStore
let session: AgentShellSession

async function run(command: string) {
  const result = await session.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}\n${result.stdout}`)
  return result
}

const write = (path: string, content: string) => run(`cat > ${path} <<'EOF'\n${content}EOF`)

const liveRungs = () => store.getState().ladderFlows.find((flow) => flow.name === 'Belt')?.rungs ?? []

beforeEach(async () => {
  store = createTestStore()
  session = agentShellSession(store)
  await run('openplc pou create Belt --type program --language ld')
  await run('openplc pou create Mixer --type program --language fbd')
  await session.acceptAll()
  await write(LADDER, ladderFile(RUNGS))
  await write(DIAGRAM, `PROGRAM Mixer\n${FBD_VARS}\n\n${ELEMENTS.join('\n')}\nEND_PROGRAM\n`)
  await session.acceptAll()
})

afterEach(() => endAgentShellSession(store))

describe('Ladder text sections', () => {
  it('names the POU of a file path, and no POU for other files', () => {
    expect(pouOfPath(LADDER)).toBe('Belt')
    expect(pouOfPath('pous/function-blocks/Valve.st')).toBe('Valve')
    expect(pouOfPath('globals/Resource.var')).toBeUndefined()
    expect(pouOfPath('project.json')).toBeUndefined()
  })

  it('splits a file into declarations, rungs and closing lines, and puts it back together', () => {
    const file = ladderFile(RUNGS)
    const sections = ladderSections(file)
    expect(sections.rungs.map((rung) => rung.id)).toEqual(['seal', 'count', 'alarm'])
    expect(sections.rungs[1].lines).toHaveLength(2)
    expect(sections.head[0]).toBe('PROGRAM Belt')
    expect(sections.tail[0]).toBe('END_PROGRAM')
    expect(ladderSections('PROGRAM Empty\nEND_PROGRAM\n').rungs).toEqual([])
    expect(withRungFrom(file, file, 'count', true)).toBe(file)
  })

  it('replaces, removes and inserts one rung from another version of the file', () => {
    const base = ladderFile(RUNGS)
    const edited = ladderFile([
      RUNGS[0],
      '  (Start | Motor | Jog) & !Stop -> Motor;',
      'RUNG jam',
      '  Motor & Jog -> Alarm;',
      RUNGS[2],
      RUNGS[3],
    ])
    const replaced = withRungFrom(base, edited, 'seal', false)
    expect(replaced).toContain('(Start | Motor | Jog)')
    expect(ladderSections(replaced).rungs.map((rung) => rung.id)).toEqual(['seal', 'count', 'alarm'])
    expect(ladderSections(withRungFrom(base, edited, 'alarm', false)).rungs.map((rung) => rung.id)).toEqual([
      'seal',
      'count',
    ])
    expect(ladderSections(withRungFrom(base, edited, 'jam', false)).rungs.map((rung) => rung.id)).toEqual([
      'seal',
      'jam',
      'count',
      'alarm',
    ])
    const declared = edited.replace('    C0 : CTU;', '    C0 : CTU;\n    Extra : BOOL;')
    expect(withRungFrom(base, declared, 'seal', true)).toContain('Extra : BOOL;')
    expect(withRungFrom(base, declared, 'seal', false)).not.toContain('Extra : BOOL;')
  })
})

describe('review of a Ladder POU', () => {
  const edit = () =>
    write(
      LADDER,
      ladderFile([
        RUNGS[0],
        '  (Start | Motor | Jog) & !Stop -> Motor;',
        'RUNG jam',
        '  Motor & Jog -> Alarm;',
        RUNGS[2],
        RUNGS[3],
      ]),
    )

  it('keeps what the agent removed beside what it wrote, each rung marked', async () => {
    await edit()
    const review = session.reviewOf('Belt')
    const shown = review?.store.getState().ladderFlows.find((flow) => flow.name === 'Belt')?.rungs ?? []
    expect(shown.map((rung) => `${rung.id}:${review?.rungs.get(rung.id)?.mark ?? 'same'}`)).toEqual([
      'seal::before:before',
      'seal:modified',
      'jam:added',
      'count:same',
      'alarm:removed',
    ])
    expect(review?.rungs.get('seal::before')?.rungId).toBe('seal')
    expect(review?.diagramChanged).toBe(true)
    expect(review?.store.getState().workspace.isReviewOnly).toBe(true)
    const changed = shown.find((rung) => rung.id === 'seal')
    const marked = changed?.nodes.filter((node) => (node.className ?? '').length > 0) ?? []
    expect(marked.map((node) => Reflect.get(Reflect.get(node.data, 'variable') ?? {}, 'name'))).toEqual(['Jog'])
    expect(liveRungs().map((rung) => rung.id)).toEqual(['seal', 'count', 'alarm'])
  })

  it('accepts one rung and leaves the others waiting', async () => {
    await edit()
    expect(await session.acceptRung(LADDER, 'jam')).toBe(true)
    expect(liveRungs().map((rung) => rung.id)).toEqual(['seal', 'jam', 'count', 'alarm'])
    const marks = [...(session.reviewOf('Belt')?.rungs.values() ?? [])].map((rung) => `${rung.rungId}:${rung.mark}`)
    expect(marks).toEqual(['seal:before', 'seal:modified', 'alarm:removed'])
    expect(await session.acceptRung(LADDER, 'alarm')).toBe(true)
    expect(liveRungs().map((rung) => rung.id)).toEqual(['seal', 'jam', 'count'])
  })

  it('rejects one rung, back to how the project has it', async () => {
    await edit()
    expect(await session.rejectRung(LADDER, 'seal')).toBe(true)
    expect(await session.rejectRung(LADDER, 'alarm')).toBe(true)
    const marks = [...(session.reviewOf('Belt')?.rungs.values() ?? [])].map((rung) => `${rung.rungId}:${rung.mark}`)
    expect(marks).toEqual(['jam:added'])
    expect(await session.rejectRung(LADDER, 'jam')).toBe(true)
    expect(store.getState().aiShell.textChanges).toEqual([])
    expect(await session.acceptRung(LADDER, 'jam')).toBe(false)
  })
})

describe('review of an FBD POU', () => {
  it('marks added, changed and removed elements on the diagram the editor draws', async () => {
    const edited = [
      '@t0 = T0:TON(IN := Start, PT := T#9s)',
      '@c0 = C0:CTU(CU := @t0.Q, R := @either.OUT, PV := 5)',
      '@lamp = OUT Lamp := @c0.Q',
      '@either = OR(IN1 := Reset, IN2 := Stop)',
    ]
    await write(DIAGRAM, `PROGRAM Mixer\n${FBD_VARS}\n\n${edited.join('\n')}\nEND_PROGRAM\n`)
    const review = session.reviewOf('Mixer')
    const shown = review?.store.getState().fbdFlows.find((flow) => flow.name === 'Mixer')?.rung
    const live = store.getState().fbdFlows.find((flow) => flow.name === 'Mixer')?.rung
    const marked = shown?.nodes.filter((node) => (node.className ?? '').length > 0) ?? []
    expect(review?.diagramChanged).toBe(true)
    expect(marked.some((node) => node.id === 'either')).toBe(true)
    expect(marked.some((node) => node.id === 'count')).toBe(true)
    expect(shown?.nodes.some((node) => node.id === 'count')).toBe(true)
    expect(live?.nodes.some((node) => node.id === 'either')).toBe(false)
    expect(shown?.nodes.find((node) => node.id === 'lamp')?.className ?? '').toBe('')
    expect(shown?.nodes.length).toBeGreaterThan(live?.nodes.length ?? 0)
    expect(shown?.edges.some((edge) => edge.style?.stroke !== undefined)).toBe(true)
  })

  it('has no review for a POU without a pending change', () => {
    expect(session.reviewOf('Mixer')).toBeUndefined()
    expect(session.reviewOf('Belt')).toBeUndefined()
  })
})
