// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import type { RungLadderState } from '@root/frontend/store/slices/ladder/types'
import { createTestStore } from '@root/frontend/store/testing'

import { listProjectFiles } from '../../save-actions'
import { readGraphicalPouSections } from '../../../utils/PLC/pou-text-parser'
import { ladderFileFromText, ladderFileText, ladderRungsOf } from '../ladder-file'
import { agentShellSession, AgentShellSession, endAgentShellSession } from '../session'

const MAIN = 'pous/programs/Main.ld'

const DECLARATIONS = `  VAR
    Start : BOOL;
    Stop : BOOL;
    Motor : BOOL;
    Reset : BOOL;
    Clear : BOOL;
    Done : BOOL;
    Count : INT;
    C0 : CTU;
    C1 : CTUD;
    T0 : TON;
  END_VAR`

let store: OpenPLCStore
let session: AgentShellSession

async function run(command: string) {
  const result = await session.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result
}

const rungs = (): RungLadderState[] => store.getState().ladderFlows.find((flow) => flow.name === 'Main')?.rungs ?? []

/** A rung as it is saved, without the editor's UI-only node flags. */
const saved = (rung: RungLadderState | undefined): string =>
  JSON.stringify(rung, (key, value: unknown) => (key === 'dragging' || key === 'selected' ? undefined : value))

/** Writes `body` as the rungs of Main, keeping its header and the declarations above. */
async function writeRungs(body: string): Promise<{ exitCode: number; stderr: string }> {
  const file = `PROGRAM Main\n${DECLARATIONS}\n\n${body}\nEND_PROGRAM\n`
  return session.run(`cat > ${MAIN} <<'EOF'\n${file}EOF`)
}

beforeEach(async () => {
  store = createTestStore()
  session = agentShellSession(store)
  await run('openplc pou create Main --type program --language ld')
  await session.acceptAll()
})

afterEach(() => endAgentShellSession(store))

describe('Ladder POUs in the agent shell', () => {
  it('writes a parallel of series groups in their own parentheses, reads it back without them and compiles it', async () => {
    const write = await writeRungs('RUNG grouped\n  ((Start & Stop) | (Reset & Clear)) -> Done;')
    expect(write.stderr).toBe('')
    expect(write.exitCode).toBe(0)
    expect((await run(`cat ${MAIN}`)).stdout).toContain('RUNG grouped\n  (Start & Stop | Reset & Clear) -> Done;')
    const grouped = (await run('openplc pou st Main')).stdout
    expect(grouped).toContain('Done := Clear AND Reset OR Stop AND Start;')
    await writeRungs('RUNG grouped\n  (Start & Stop | Reset & Clear) -> Done;')
    expect((await run('openplc pou st Main')).stdout).toBe(grouped)
  })

  it('shows a Ladder POU as text, not as the diagram JSON', async () => {
    const { stdout } = await run(`cat ${MAIN}`)
    expect(stdout).toMatch(/^PROGRAM Main/)
    expect(stdout).not.toContain('"nodes"')
  })

  it('writes rungs with a CTU whose R pin takes a network, and accepting puts them in the diagram', async () => {
    const write = await writeRungs(
      [
        'RUNG first "start and stop"',
        '  (Start | Motor) & !Stop -> Motor;',
        'RUNG second',
        '  Motor & C0:CTU(R := {(Reset | Clear)}, PV := 10, CV => Count) -> Done;',
      ].join('\n'),
    )
    expect(write.stderr).toBe('')
    expect(write.exitCode).toBe(0)
    expect(rungs()).toHaveLength(0)
    expect(await session.acceptAll()).toBe(true)
    expect(rungs().map((rung) => rung.id)).toEqual(['first', 'second'])
    const counter = rungs()[1]
    expect(counter.handleBranches?.map((branch) => branch.handleId)).toEqual(['R'])
    const { stdout } = await run(`cat ${MAIN}`)
    expect(stdout).toContain('Motor & C0:CTU(R := {(Reset | Clear)}, PV := 10, CV => Count) -> Done;')
  })

  it('keeps the diagram of every rung it did not change', async () => {
    await writeRungs('RUNG a\n  Start -> Motor;\nRUNG b\n  Stop -> Done;\nRUNG c\n  Reset -> Clear;')
    await session.acceptAll()
    const [a, b, c] = rungs()
    await run(`sed -i 's/Stop -> Done;/!Stop -> Done;/' ${MAIN}`)
    await session.acceptAll()
    const [a2, b2, c2] = rungs()
    expect(saved(a2)).toBe(saved(a))
    expect(saved(c2)).toBe(saved(c))
    expect(saved(b2)).not.toBe(saved(b))
    expect((await run(`cat ${MAIN}`)).stdout).toContain('!Stop -> Done;')
  })

  it('reviews a two-rung edit rung by rung', async () => {
    await writeRungs(
      'RUNG a\n  Start -> Motor;\nRUNG b\n  Stop -> Done;\nRUNG c\n  Reset -> Clear;\nRUNG d\n  Count -> Done;',
    )
    await session.acceptAll()
    await run(`sed -i 's/Start -> Motor;/Start \\& !Stop -> Motor;/; s/Count -> Done;/Clear -> Done;/' ${MAIN}`)
    expect(store.getState().aiShell.textChanges).toHaveLength(1)
    expect(await session.acceptRung(MAIN, 'a')).toBe(true)
    const text = (await run(`cat ${MAIN}`)).stdout
    expect(text).toContain('Start & !Stop -> Motor;')
    expect(rungs()[3].id).toBe('d')
    expect(store.getState().aiShell.textChanges).toHaveLength(1)
  })

  describe('editing rungs that already exist', () => {
    const SEED = [
      'RUNG motor "start and stop"',
      '  (Start | Motor) & !Stop -> Motor;',
      'RUNG counter',
      '  Motor & C0:CTU(R := {(Reset | Clear)}, PV := 10, CV => Count) -> Done;',
      'RUNG lamp',
      '  Done -> Clear;',
    ].join('\n')

    beforeEach(async () => {
      await writeRungs(SEED)
      await session.acceptAll()
    })

    const text = async (): Promise<string> => (await run(`cat ${MAIN}`)).stdout
    const writeFile = (content: string) => run(`cat > ${MAIN} <<'EOF'\n${content.trimEnd()}\nEOF`)

    it('changes the contact network on the CTU R pin and leaves the other rungs as saved', async () => {
      const [motor, , lamp] = rungs()
      await run(`sed -i 's/R := {(Reset | Clear)}/R := {Reset \\& !Stop | Clear \\& Done}/' ${MAIN}`)
      expect(await session.acceptAll()).toBe(true)
      expect(await text()).toContain('C0:CTU(R := {(Reset & !Stop | Clear & Done)}, PV := 10, CV => Count) -> Done;')
      const [motor2, counter2, lamp2] = rungs()
      expect(saved(motor2)).toBe(saved(motor))
      expect(saved(lamp2)).toBe(saved(lamp))
      const network = counter2.nodes.filter((node) => node.data.branchContext !== undefined)
      expect(network.filter((node) => node.type === 'contact')).toHaveLength(4)
      expect(counter2.handleBranches?.map((branch) => branch.handleId)).toEqual(['R'])
    })

    it('adds a branch to the main contact network of a rung', async () => {
      await run(`sed -i 's/(Start | Motor) \\& !Stop/(Start | Motor | Clear \\& Done) \\& !Stop \\& !Reset/' ${MAIN}`)
      await session.acceptAll()
      expect(await text()).toContain('(Start | Motor | Clear & Done) & !Stop & !Reset -> Motor;')
      expect(rungs()[0].nodes.filter((node) => node.type === 'contact')).toHaveLength(6)
    })

    it('replaces a pin network with a variable, and a variable with a network', async () => {
      await run(
        `sed -i 's/R := {(Reset | Clear)}/R := Reset/; s/Done -> Clear;/Done \\& S0:SR(R := {Stop}) -> Clear;/' ${MAIN}`,
      )
      await session.acceptAll()
      const current = await text()
      expect(current).toContain('C0:CTU(R := Reset, PV := 10, CV => Count) -> Done;')
      expect(current).toContain('Done & S0:SR(R := {Stop}) -> Clear;')
      expect(rungs()[1].handleBranches ?? []).toEqual([])
    })

    it('deletes a rung, inserts a new one between others, and keeps the order', async () => {
      const edited = (await text())
        .replace('RUNG lamp\n  Done -> Clear;\n', '')
        .replace('RUNG counter', 'RUNG inserted\n  Clear & !Done -> Reset;\nRUNG counter')
      await run(`cat > ${MAIN} <<'EOF'\n${edited.endsWith('\n') ? edited : `${edited}\n`}EOF`)
      await session.acceptAll()
      expect(rungs().map((rung) => rung.id)).toEqual(['motor', 'inserted', 'counter'])
    })

    it('edits networks on several pins of one block and leaves the other rungs as saved', async () => {
      const several =
        'Motor & C1:CTUD(EN, CU := {Start & !Stop}, CD := {(Reset | Clear)}, R := Done, PV := 5, QU => {T0:TON(PT := T#2s) -> Done}, QD => {(-> Clear | -> +Reset)}) -> Motor;'
      const appended = (await text()).replace(/\nEND_PROGRAM\s*$/, `\nRUNG updown\n  ${several}\nEND_PROGRAM\n`)
      await writeFile(appended)
      expect(await session.acceptAll()).toBe(true)
      expect(await text()).toContain(several)
      const [motor, counter, lamp, updown] = rungs()

      const edited = several
        .replace('CD := {(Reset | Clear)}', 'CD := {(Reset | Clear & !Start)}')
        .replace('QD => {(-> Clear | -> +Reset)}', 'QD => {Stop -> Clear}')
      await writeFile((await text()).replace(several, edited))
      expect(await session.acceptAll()).toBe(true)
      expect(await text()).toContain(edited)
      const [motor2, counter2, lamp2, updown2] = rungs()
      expect(saved(motor2)).toBe(saved(motor))
      expect(saved(counter2)).toBe(saved(counter))
      expect(saved(lamp2)).toBe(saved(lamp))
      expect(saved(updown2)).not.toBe(saved(updown))
      const branches = (updown2.handleBranches ?? []).map((branch) => `${branch.handleId}:${branch.direction}`).sort()
      expect(branches).toEqual(['CD:input', 'CU:input', 'QD:output', 'QU:output'])
    })

    it('shows a rung with an element wired to nothing as read-only, with the reason, and still writes the others', async () => {
      const live = listProjectFiles(store).find((spec) => spec.path === MAIN)?.content ?? ''
      const body = readGraphicalPouSections(live, 'program').body
      const drawn = ladderRungsOf(JSON.parse(body)).map((rung) =>
        rung.id !== 'lamp'
          ? rung
          : {
              ...rung,
              nodes: rung.nodes.flatMap((node) =>
                node.type === 'contact' ? [node, { ...node, id: `${node.id}_stray` }] : [node],
              ),
            },
      )
      const broken = live.replace(body, JSON.stringify({ name: 'Main', rungs: drawn }, null, 2))
      const shown = ladderFileText(store, 'Main', 'program', broken)
      expect(shown).toMatch(
        /RUNG lamp READONLY\n {2}\(\* READONLY: a contact \(\w+\) is not wired in series between the power rails \*\)/,
      )
      expect(shown).toContain('RUNG motor "start and stop"\n  (Start | Motor) & !Stop -> Motor;')

      const written = ladderFileFromText(
        store,
        'Main',
        'program',
        shown.replace('(Start | Motor) & !Stop', '(Start | Motor) & !Stop & !Reset'),
        broken,
      )
      if (!written.ok) throw new Error(written.reason)
      const [motor, counter, lamp] = ladderRungsOf(
        JSON.parse(readGraphicalPouSections(written.content, 'program').body),
      )
      expect(lamp).toEqual(drawn[2])
      expect(counter).toEqual(drawn[1])
      expect(motor).not.toEqual(drawn[0])
      expect(motor.nodes.filter((node) => node.type === 'contact')).toHaveLength(4)

      const touched = ladderFileFromText(
        store,
        'Main',
        'program',
        shown.replace('RUNG lamp READONLY', 'RUNG lamp READONLY "lamp test"'),
        broken,
      )
      expect(touched).toEqual({ ok: false, reason: expect.stringContaining('rung lamp is read-only') })

      const redrawn = ladderFileFromText(
        store,
        'Main',
        'program',
        shown.replace(/RUNG lamp READONLY[\s\S]*?\*\);/, 'RUNG lamp\n  Done -> Clear;'),
        broken,
      )
      if (!redrawn.ok) throw new Error(redrawn.reason)
      expect(ladderFileText(store, 'Main', 'program', redrawn.content)).toContain('RUNG lamp\n  Done -> Clear;')
    })

    it('shows a contact named with a space between back-ticks, and writes an edit of its rung', async () => {
      const live = listProjectFiles(store).find((spec) => spec.path === MAIN)?.content ?? ''
      const body = readGraphicalPouSections(live, 'program').body
      const drawn = ladderRungsOf(JSON.parse(body)).map((rung) =>
        rung.id !== 'lamp'
          ? rung
          : {
              ...rung,
              nodes: rung.nodes.map((node) =>
                node.type === 'contact' ? { ...node, data: { ...node.data, variable: { name: 'Lamp Test' } } } : node,
              ),
            },
      )
      const typed = live.replace(body, JSON.stringify({ name: 'Main', rungs: drawn }, null, 2))
      const shown = ladderFileText(store, 'Main', 'program', typed)
      expect(shown).not.toContain('READONLY')
      expect(shown).toContain('`Lamp Test`')
      const written = ladderFileFromText(
        store,
        'Main',
        'program',
        shown.replace('`Lamp Test`', '`Lamp Test` & !Reset'),
        typed,
      )
      if (!written.ok) throw new Error(written.reason)
      expect(ladderFileText(store, 'Main', 'program', written.content)).toContain('`Lamp Test` & !Reset')
    })

    it('rejects a rung edit and the diagram stays as it was', async () => {
      const before = rungs().map(saved)
      await run(`sed -i 's/Done -> Clear;/!Done -> Clear;/' ${MAIN}`)
      expect(await session.rejectAll()).toBe(true)
      expect(rungs().map(saved)).toEqual(before)
    })
  })

  it('refuses invalid text with the line and column in the file, and changes nothing', async () => {
    const result = await writeRungs('RUNG a\n  Start & -> ;')
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('line 16, column 14')
    expect(store.getState().aiShell.textChanges).toEqual([])
  })

  it('refuses a block type that does not exist, pointing at it', async () => {
    const result = await writeRungs('RUNG a\n  Start & NOPE(IN := Stop) -> Motor;')
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('line 16, column 11: block type NOPE')
  })

  it.each([
    [
      'Start & C1:CTUD(CD := {Stop & T0:TON(PT := T#1s)}, PV := 1) -> Motor;',
      'line 16, column 33: blocks are not allowed inside an input-pin network',
    ],
    [
      'Start & C0:CTU(R := !Reset, PV := 10) -> Done;',
      "line 16, column 23: pin R takes a variable or a literal, not '!Reset'",
    ],
    [
      'Start & C0:CTU(R := Reset | Clear, PV := 10) -> Done;',
      'wrap a contact network in { }, as in R := {Reset | Clear}',
    ],
    ['Start & C0:CTU(PV := {Stop}) -> Done;', 'line 16, column 18: pin PV of CTU is INT, not BOOL'],
    ['Start & ADD(EN, IN1 := {Stop}, IN2 := 1) -> Done;', 'line 16, column 19: pin IN1 of ADD is ANY_NUM, not BOOL'],
    ['Start & T0:CTU(PV := 10) -> Done;', 'line 16, column 11: T0 is declared as TON, not CTU'],
    ['Start | Stop -> Motor;', 'line 16, column 9: parallel branches go in parentheses: (A | B)'],
    ['Start AND NOT Stop -> Motor;', 'line 16, column 9: use & | ! instead of AND OR NOT'],
    ['Start -> (Motor | Done);', 'line 16, column 12: -> takes one variable'],
  ])('refuses %j with its position in the file, and changes nothing', async (body, message) => {
    const result = await writeRungs(`RUNG a\n  ${body}`)
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain(message)
    expect(store.getState().aiShell.textChanges).toEqual([])
  })

  it('reads a rung comment that quotes END_VAR or END_PROGRAM as a comment', async () => {
    const body = 'RUNG a "after END_VAR"\n  Start -> Motor;\nRUNG b "runs until END_PROGRAM"\n  Stop -> Done;'
    const write = await writeRungs(body)
    expect(write.stderr).toBe('')
    expect(await session.acceptAll()).toBe(true)
    expect(rungs().map((rung) => rung.comment)).toEqual(['after END_VAR', 'runs until END_PROGRAM'])
    expect((await run(`cat ${MAIN}`)).stdout).toContain(body)
  })

  it('refuses an oversized file and deeply nested branches without hanging', async () => {
    const deep = await writeRungs(`RUNG a\n  ${'('.repeat(10000)}Start | Stop${')'.repeat(10000)} -> Motor;`)
    expect(deep.exitCode).not.toBe(0)
    expect(deep.stderr).toContain('deeper than')
    const live = listProjectFiles(store).find((spec) => spec.path === MAIN)?.content ?? ''
    const big = ladderFileFromText(
      store,
      'Main',
      'program',
      `PROGRAM Main\n${'RUNG r\n  Start -> Motor;\n'.repeat(50000)}END_PROGRAM`,
      live,
    )
    expect(big).toEqual({ ok: false, reason: expect.stringContaining('larger than') })
  })
})
