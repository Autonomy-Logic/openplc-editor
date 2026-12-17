// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'

import { buildAllProjectFileContentsPure } from '../../save-actions'
import {
  buildPouDiff,
  buildPouFileDiff,
  ladderSections,
  pouFileChanged,
  pouOfPath,
  rungReviewRef,
  withRungFrom,
} from '../pou-diff'
import { agentShellSession, AgentShellSession, endAgentShellSession } from '../../ai-shell/session'
import { createShadowStore } from '../../ai-shell/shadow-store'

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

describe('review of a Ladder POU whose rungs changed place', () => {
  const [SEAL, COUNT, ALARM] = [RUNGS.slice(0, 2), RUNGS.slice(2, 4), RUNGS.slice(4, 6)]
  const reorder = (...rungs: string[][]) => write(LADDER, ladderFile(rungs.flat()))
  const review = () => session.reviewOf('Belt')
  const drawn = () => {
    const shown =
      review()
        ?.store.getState()
        .ladderFlows.find((flow) => flow.name === 'Belt')?.rungs ?? []
    return shown.map((rung) => `${rung.id}:${review()?.rungs.get(rung.id)?.mark ?? 'same'}`)
  }
  const mark = (id: string) => {
    const found = review()?.rungs.get(id)
    if (!found) throw new Error(`no mark on ${id}`)
    return found
  }
  const order = () => liveRungs().map((rung) => rung.id)
  const pending = () => store.getState().aiShell.textChanges.map((change) => change.path)

  it('draws one of two swapped rungs removed where it was and added where it is', async () => {
    await reorder(SEAL, ALARM, COUNT)
    expect(drawn()).toEqual(['seal:same', 'alarm:added', 'count:same', 'alarm::old:removed'])
    expect(mark('alarm')).toEqual({ rungId: 'alarm', mark: 'added', moved: true })
    expect(mark('alarm::old')).toEqual({ rungId: 'alarm', mark: 'removed', moved: true })
    expect(order()).toEqual(['seal', 'count', 'alarm'])
  })

  it('marks only the rung that moved across several others', async () => {
    await reorder(ALARM, SEAL, COUNT)
    expect(drawn()).toEqual(['alarm:added', 'seal:same', 'count:same', 'alarm::old:removed'])
    await reorder(COUNT, ALARM, SEAL)
    expect(drawn()).toEqual(['seal::old:removed', 'count:same', 'alarm:same', 'seal:added'])
  })

  it('draws a rung that changed and moved as removed and added, with no changed pair', async () => {
    await reorder([ALARM[0], '  Done & !Motor & Jog -> Alarm;'], SEAL, COUNT)
    expect(drawn()).toEqual(['alarm:added', 'seal:same', 'count:same', 'alarm::old:removed'])
    expect(await session.acceptRung(LADDER, rungReviewRef(mark('alarm'), 'accept'))).toBe(true)
    expect(order()).toEqual(['alarm', 'seal', 'count'])
    expect(buildAllProjectFileContentsPure(store)[LADDER]).toContain('"Jog"')
    expect(pending()).toEqual([])
  })

  it('moves the rung in the project when its new place is accepted', async () => {
    await reorder(ALARM, SEAL, COUNT)
    expect(await session.acceptRung(LADDER, rungReviewRef(mark('alarm'), 'accept'))).toBe(true)
    expect(order()).toEqual(['alarm', 'seal', 'count'])
    expect(pending()).toEqual([])
  })

  it('takes the rung out of the project when its old place is accepted, and the new place stays to accept', async () => {
    await reorder(ALARM, SEAL, COUNT)
    expect(await session.acceptRung(LADDER, rungReviewRef(mark('alarm::old'), 'accept'))).toBe(true)
    expect(order()).toEqual(['seal', 'count'])
    expect(drawn()).toEqual(['alarm:added', 'seal:same', 'count:same'])
    expect(mark('alarm').moved).toBeUndefined()
    expect(await session.acceptRung(LADDER, rungReviewRef(mark('alarm'), 'accept'))).toBe(true)
    expect(order()).toEqual(['alarm', 'seal', 'count'])
    expect(pending()).toEqual([])
  })

  it('puts the rung back when its old place is rejected', async () => {
    await reorder(ALARM, SEAL, COUNT)
    expect(await session.rejectRung(LADDER, rungReviewRef(mark('alarm::old'), 'reject'))).toBe(true)
    expect(pending()).toEqual([])
    expect(review()).toBeUndefined()
    expect(order()).toEqual(['seal', 'count', 'alarm'])
  })

  it('drops the rung from the new place when that is rejected, and the old place stays to reject', async () => {
    await reorder(ALARM, SEAL, COUNT)
    expect(await session.rejectRung(LADDER, rungReviewRef(mark('alarm'), 'reject'))).toBe(true)
    expect(drawn()).toEqual(['seal:same', 'count:same', 'alarm:removed'])
    expect(mark('alarm').moved).toBeUndefined()
    expect(await session.rejectRung(LADDER, rungReviewRef(mark('alarm'), 'reject'))).toBe(true)
    expect(pending()).toEqual([])
    expect(order()).toEqual(['seal', 'count', 'alarm'])
  })

  it('accepts two moved rungs one at a time without marking the first again', async () => {
    await reorder(ALARM, COUNT, SEAL)
    const moved = [...(review()?.rungs.values() ?? [])].filter((rung) => rung.moved && rung.mark === 'added')
    expect(moved).toHaveLength(2)
    expect(await session.acceptRung(LADDER, rungReviewRef(moved[0], 'accept'))).toBe(true)
    const left = [...(review()?.rungs.values() ?? [])].filter((rung) => rung.mark === 'added')
    expect(left.map((rung) => rung.rungId)).toEqual([moved[1].rungId])
    expect(await session.acceptRung(LADDER, rungReviewRef(left[0], 'accept'))).toBe(true)
    expect(order()).toEqual(['alarm', 'count', 'seal'])
    expect(pending()).toEqual([])
  })

  it('names the rung itself for a mark of a rung that kept its place', () => {
    expect(rungReviewRef({ rungId: 'seal', mark: 'modified' }, 'accept')).toBe('seal')
    expect(rungReviewRef({ rungId: 'seal', mark: 'removed' }, 'reject')).toBe('seal')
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
    expect(marked.some((node) => node.id === 'either')).toBe(true)
    expect(marked.some((node) => node.id === 'count')).toBe(true)
    expect(shown?.nodes.some((node) => node.id === 'count')).toBe(true)
    expect(live?.nodes.some((node) => node.id === 'either')).toBe(false)
    expect(shown?.nodes.find((node) => node.id === 'lamp')?.className ?? '').toBe('')
    expect(shown?.nodes.length).toBeGreaterThan(live?.nodes.length ?? 0)
    expect(shown?.edges.some((edge) => edge.style?.stroke !== undefined)).toBe(true)
  })

  describe('elements that read the same under a new id', () => {
    const variable = (id: string, name: string, y: number) => ({
      id,
      type: 'input-variable',
      position: { x: 0, y },
      data: { variable: { name } },
    })
    const block = (id: string, name: string, y: number) => ({
      id,
      type: 'block',
      position: { x: 200, y },
      data: { variant: { name }, variable: { name: '' } },
    })
    const wire = (source: string, target: string) => ({
      id: `${source}-${target}`,
      source,
      target,
      sourceHandle: 'OUT',
      targetHandle: 'IN',
    })
    type Diagram = { nodes: ReturnType<typeof variable>[]; edges: ReturnType<typeof wire>[] }
    const withDiagram = (diagram: Diagram) => {
      const copy = createShadowStore(store)
      copy.setState({
        fbdFlows: copy
          .getState()
          .fbdFlows.map((flow) => (flow.name === 'Mixer' ? { ...flow, rung: { ...flow.rung, ...diagram } } : flow)),
      })
      return copy
    }
    const merged = (before: Diagram, after: Diagram) => {
      const diff = buildPouDiff(withDiagram(before), withDiagram(after), { path: DIAGRAM, live: '', agent: '' })
      const rung = diff?.store.getState().fbdFlows.find((flow) => flow.name === 'Mixer')?.rung
      return {
        nodes: (rung?.nodes ?? []).map((node) => `${node.id}:${node.className ?? ''}`),
        edges: (rung?.edges ?? []).map((edge) => `${edge.source}>${edge.target}:${String(edge.style?.stroke ?? '')}`),
      }
    }

    it('draws a removed wire on the element that took the place of its end', () => {
      const shown = merged(
        { nodes: [variable('old', 'Start', 0), block('gate', 'AND', 0)], edges: [wire('old', 'gate')] },
        { nodes: [variable('new', 'Start', 0), block('gate', 'AND', 0)], edges: [] },
      )
      expect(shown.nodes).toEqual(['new:', 'gate:'])
      expect(shown.edges).toEqual(['new>gate:#ef4444'])
    })

    it('pairs elements that read the same by what they are wired to, so no wire is marked', () => {
      const blocks = [block('first', 'AND', 0), block('second', 'OR', 100)]
      const shown = merged(
        {
          nodes: [variable('old1', 'Reset', 0), variable('old2', 'Reset', 100), ...blocks],
          edges: [wire('old1', 'first'), wire('old2', 'second')],
        },
        {
          nodes: [variable('new1', 'Reset', 100), variable('new2', 'Reset', 0), ...blocks],
          edges: [wire('new1', 'second'), wire('new2', 'first')],
        },
      )
      expect(shown.nodes).toEqual(['new1:', 'new2:', 'first:', 'second:'])
      expect(shown.edges).toEqual(['new1>second:', 'new2>first:'])
    })
  })

  it('has no review for a POU without a pending change', () => {
    expect(session.reviewOf('Mixer')).toBeUndefined()
    expect(session.reviewOf('Belt')).toBeUndefined()
  })
})

describe('diff of two versions of a diagram file', () => {
  const stored = (path: string) => buildAllProjectFileContentsPure(store)[path] ?? ''

  it('marks the rungs that differ between two stored Ladder files, and the declarations as text', async () => {
    const before = stored(LADDER)
    await write(
      LADDER,
      ladderFile(
        [RUNGS[0], '  (Start | Motor | Jog) & !Stop -> Motor;', RUNGS[2], RUNGS[3], 'RUNG extra', '  Jog -> Alarm;'],
        LADDER_VARS.replace('    C0 : CTU;', '    C0 : CTU;\n    Extra : BOOL;'),
      ),
    )
    await session.acceptAll()
    const after = stored(LADDER)

    expect(pouFileChanged(store, LADDER, before, after)).toBe(true)
    const diff = buildPouFileDiff(store, LADDER, before, after)
    expect(diff?.language).toBe('ld')
    expect(diff?.isNew).toBe(false)
    expect(diff?.store.getState().workspace.isReviewOnly).toBe(true)
    expect([...(diff?.rungs ?? [])].map(([id, rung]) => `${id} ${rung.mark}`)).toEqual([
      'seal::before before',
      'seal modified',
      'extra added',
      'alarm removed',
    ])
    expect(diff?.variablesText.before).not.toContain('Extra : BOOL;')
    expect(diff?.variablesText.after).toContain('Extra : BOOL;')
    const drawn = diff?.store.getState().ladderFlows.find((flow) => flow.name === 'Belt')?.rungs ?? []
    expect(drawn.map((rung) => rung.id)).toEqual(['seal::before', 'seal', 'count', 'extra', 'alarm'])
    // The project itself is not touched by drawing a diff of it.
    expect(liveRungs().map((rung) => rung.id)).toEqual(['seal', 'count', 'extra'])
  })

  it('does not call a file changed when only what the editor keeps for itself differs', () => {
    const before = stored(LADDER)
    expect(before).toContain('"reactFlowViewport"')
    const moved = before.replace(/"reactFlowViewport": \[[^\]]*\]/, '"reactFlowViewport": [9999, 9999]')
    expect(moved).not.toBe(before)
    expect(pouFileChanged(store, LADDER, before, moved)).toBe(false)
    expect(pouFileChanged(store, LADDER, before, before)).toBe(false)
    expect(pouFileChanged(store, 'pous/programs/Main.st', 'a', 'b')).toBe(true)
  })

  it('calls a file changed when its text does not describe the diagram and the stored files differ', () => {
    const stored = buildAllProjectFileContentsPure(store)[LADDER] ?? ''
    const from = stored.indexOf('{')
    const to = stored.lastIndexOf('}') + 1
    const body: { rungs: { nodes: { id: string; type: string }[] }[] } = JSON.parse(stored.slice(from, to))
    const contact = body.rungs[0].nodes.find((node) => node.type === 'contact')
    if (!contact) throw new Error('no contact')
    // A contact no wire reaches: the rung has no text form and reads READONLY.
    body.rungs[0].nodes.push({ ...contact, id: 'CONTACT_stray' })
    const opaque = `${stored.slice(0, from)}${JSON.stringify(body, null, 2)}${stored.slice(to)}`
    const moved = opaque.replace(/"reactFlowViewport": \[[^\]]*\]/, '"reactFlowViewport": [9999, 9999]')
    expect(moved).not.toBe(opaque)
    expect(pouFileChanged(store, LADDER, opaque, moved)).toBe(true)
    expect(pouFileChanged(store, LADDER, opaque, opaque)).toBe(false)
  })

  it('draws an added file as all new and a deleted file as all removed', () => {
    const content = stored(LADDER)
    const added = buildPouFileDiff(store, LADDER, '', content)
    expect(added?.isNew).toBe(true)
    expect([...(added?.rungs.values() ?? [])].map((rung) => rung.mark)).toEqual(['added', 'added', 'added'])
    const deleted = buildPouFileDiff(store, LADDER, content, '')
    expect([...(deleted?.rungs.values() ?? [])].map((rung) => rung.mark)).toEqual(['removed', 'removed', 'removed'])
    expect(deleted?.variablesText.after).toBe('')
    expect(buildPouFileDiff(store, LADDER, 'not a POU', 'neither')).toBeUndefined()
    expect(buildPouFileDiff(store, 'pous/programs/Main.st', 'a', 'b')).toBeUndefined()
  })

  it('marks the elements that differ between two stored FBD files', async () => {
    const before = stored(DIAGRAM)
    await write(
      DIAGRAM,
      `PROGRAM Mixer\n${FBD_VARS}\n\n${[ELEMENTS[0], ELEMENTS[1].replace('PV := 5', 'PV := 9'), ELEMENTS[2]].join('\n')}\nEND_PROGRAM\n`,
    )
    await session.acceptAll()
    const after = stored(DIAGRAM)
    expect(pouFileChanged(store, DIAGRAM, before, after)).toBe(true)
    const diff = buildPouFileDiff(store, DIAGRAM, before, after)
    const nodes = diff?.store.getState().fbdFlows.find((flow) => flow.name === 'Mixer')?.rung.nodes ?? []
    const marks = (color: string) => nodes.filter((node) => node.className?.includes(`ring-${color}-500`)).length
    expect(marks('red')).toBeGreaterThan(0)
    expect(marks('yellow') + marks('green')).toBeGreaterThan(0)
  })
})
