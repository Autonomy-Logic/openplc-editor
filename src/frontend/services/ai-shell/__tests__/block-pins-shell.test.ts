// @vitest-environment node
import { applyPouText, listProjectFiles } from '@root/frontend/services/save-actions'
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'
import { updateFbdBlockToDefinition } from '@root/frontend/store/slices/fbd/utils/update-block'
import { updateLadderBlockToDefinition } from '@root/frontend/store/slices/ladder/utils/update-block'
import { blockDivergesFromDefinition, placedBlockVariant } from '@root/frontend/utils/graphical/block-definition'
import { pouLabelSource } from '@root/middleware/shared/utils/ladder-layout/labels'

import { fbdFileWithRung } from '../fbd-file'
import { agentShellSession, AgentShellSession, endAgentShellSession } from '../session'

const CTL = '/project/pous/function-blocks/Ctl.st'
const MAIN = '/project/pous/programs/Main.fbd'
const LAD = '/project/pous/programs/Lad.ld'

const VARS = `  VAR
    Start : BOOL;
    Stop : BOOL;
    Extra : BOOL;
    Lamp : BOOL;
    C1 : Ctl;
  END_VAR`

let store: OpenPLCStore
let session: AgentShellSession

async function run(command: string) {
  const result = await session.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result
}

const write = (path: string, text: string) => session.run(`cat > ${path} <<'EOF'\n${text}EOF`)

/** The function block Ctl with `inputs` as its BOOL inputs. */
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
    '',
  ].join('\n')

const fbd = (call: string) => `PROGRAM Main\n${VARS}\n\n@c1 = C1:Ctl(${call})\n@lamp = OUT Lamp := @c1.Q\nEND_PROGRAM\n`
const ladder = (call: string) => `PROGRAM Lad\n${VARS}\n\nRUNG r1\n  Start & C1:Ctl(${call}) -> Lamp;\nEND_PROGRAM\n`

/** The pins of the Ctl block as the live diagram of `pou` stores them. */
function livePins(pou: 'Main' | 'Lad'): string[] {
  const state = store.getState()
  const nodes =
    pou === 'Main'
      ? (state.fbdFlows.find((flow) => flow.name === pou)?.rung.nodes ?? [])
      : (state.ladderFlows.find((flow) => flow.name === pou)?.rungs.flatMap((rung) => rung.nodes) ?? [])
  const block = nodes.find((node) => node.type === 'block')
  return (placedBlockVariant(block?.data)?.variables ?? []).map((pin) => pin.name)
}

const reviewPaths = () => store.getState().aiShell.textChanges.map((change) => change.path)

beforeEach(async () => {
  store = createTestStore()
  session = agentShellSession(store)
  await run('openplc pou create Ctl --type function-block --language st')
  await run('openplc pou create Main --type program --language fbd')
  await run('openplc pou create Lad --type program --language ld')
  await run(`cat > ${CTL} <<'EOF'\n${ctl(['A', 'B'])}EOF`)
  await run(`cat > ${MAIN} <<'EOF'\n${fbd('A := Start, B := Stop')}EOF`)
  await run(`cat > ${LAD} <<'EOF'\n${ladder('B := Stop')}EOF`)
  expect(await session.acceptAll()).toBe(true)
})

afterEach(() => endAgentShellSession(store))

describe('a change to the pins of a function block used in diagrams', () => {
  it('updates its blocks in the FBD and Ladder diagrams, lists both for review, and a later write wires the pin', async () => {
    const added = await write(CTL, ctl(['A', 'B', 'C']))
    expect(added.exitCode).toBe(0)
    expect(added.stderr).toContain('pous/programs/Main.fbd changed: 1 block(s) of Ctl updated to its new pins')
    expect(added.stderr).toContain('pous/programs/Lad.ld changed: 1 block(s) of Ctl updated to its new pins')
    expect(added.stderr).not.toContain('removed')
    expect(reviewPaths()).toEqual(
      expect.arrayContaining(['pous/function-blocks/Ctl.st', 'pous/programs/Main.fbd', 'pous/programs/Lad.ld']),
    )
    const diagrams = store.getState().aiShell.textChanges.filter((change) => change.path.startsWith('pous/programs/'))
    expect(diagrams).toHaveLength(2)
    for (const change of diagrams) {
      expect(change.diagram?.agent).toContain('"name": "C"')
      expect(change.diagram?.live).not.toContain('"name": "C"')
      expect(change.command).toBeUndefined()
    }

    const read = (await run(`cat ${MAIN} ${LAD}`)).stdout
    expect(read).not.toContain('READONLY')
    expect(read).toMatch(/@c1 = C1:Ctl\(A := Start AT \d+,\d+, B := Stop AT \d+,\d+\)/)
    expect(read).toContain('Start & C1:Ctl(B := Stop) -> Lamp;')

    expect((await write(MAIN, fbd('A := Start, B := Stop, C := Extra'))).stderr).toBe('')
    expect((await write(LAD, ladder('B := Stop, C := Extra'))).stderr).toBe('')
    const wired = (await run(`cat ${MAIN} ${LAD}`)).stdout
    expect(wired).toMatch(/@c1 = C1:Ctl\(A := Start AT \d+,\d+, B := Stop AT \d+,\d+, C := Extra AT \d+,\d+\)/)
    expect(wired).toContain('Start & C1:Ctl(B := Stop, C := Extra) -> Lamp;')
    expect(wired).not.toContain('READONLY')

    expect(livePins('Main')).not.toContain('C')
    expect(await session.acceptAll()).toBe(true)
    expect(reviewPaths()).toEqual([])
    expect(livePins('Main')).toContain('C')
    expect(livePins('Lad')).toContain('C')
    const live = (await run(`cat ${MAIN} ${LAD}`)).stdout
    expect(live).toMatch(/C := Extra AT \d+,\d+/)
    expect(live).toContain('Start & C1:Ctl(B := Stop, C := Extra) -> Lamp;')
    expect(live).not.toContain('READONLY')
  })

  it('accepting the function block alone puts the updated diagrams in the live project', async () => {
    await write(CTL, ctl(['A', 'B', 'C']))
    expect(await session.acceptFile('pous/function-blocks/Ctl.st')).toBe(true)
    expect(reviewPaths()).toEqual([])
    expect(livePins('Main')).toContain('C')
    expect(livePins('Lad')).toContain('C')
    expect(store.getState().workspace.editingState).toBe('unsaved')
  })

  it('removes the wire of a removed pin, tells the agent, and leaves both diagrams writable', async () => {
    const removed = await write(CTL, ctl(['A']))
    expect(removed.exitCode).toBe(0)
    expect(removed.stderr).toContain(
      'pous/programs/Main.fbd changed: 1 block(s) of Ctl updated to its new pins; ' +
        'the wire on pin B of Ctl C1 was removed: Ctl has no pin B now',
    )
    expect(removed.stderr).toContain(
      'pous/programs/Lad.ld changed: 1 block(s) of Ctl updated to its new pins; ' +
        'the wire on pin B of Ctl C1 was removed: Ctl has no pin B now',
    )
    const read = (await run(`cat ${MAIN} ${LAD}`)).stdout
    expect(read).not.toContain('READONLY')
    expect(read).not.toContain('B := Stop')
    expect((await write(MAIN, fbd('A := Extra'))).stderr).toBe('')
    expect(await session.acceptAll()).toBe(true)
    expect(livePins('Main')).not.toContain('B')
    expect(livePins('Lad')).not.toContain('B')
    expect((await run(`cat ${MAIN}`)).stdout).toMatch(/@c1 = C1:Ctl\(A := Extra AT \d+,\d+\)/)
    expect((await run(`cat ${LAD}`)).stdout).toContain('Start & C1:Ctl() -> Lamp;')
  })

  it('renames a pin: the wire on the old name is removed with a note and the new name can be wired', async () => {
    const renamed = await write(CTL, ctl(['A', 'Hold']))
    expect(renamed.stderr).toContain('the wire on pin B of Ctl C1 was removed: Ctl has no pin B now')
    expect((await run(`cat ${MAIN} ${LAD}`)).stdout).not.toContain('READONLY')
    expect((await write(MAIN, fbd('A := Start, Hold := Stop'))).stderr).toBe('')
    expect((await write(LAD, ladder('Hold := Stop'))).stderr).toBe('')
    expect(await session.acceptAll()).toBe(true)
    expect(livePins('Main')).toEqual(expect.arrayContaining(['A', 'Hold', 'Q']))
    expect(livePins('Lad')).toContain('Hold')
    const live = (await run(`cat ${MAIN} ${LAD}`)).stdout
    expect(live).toMatch(/Hold := Stop AT \d+,\d+/)
    expect(live).toContain('Start & C1:Ctl(Hold := Stop) -> Lamp;')
  })

  it('leaves the diagrams alone when only the local variables of the function block change', async () => {
    const text = ctl(['A', 'B']).replace('  VAR_OUTPUT', '  VAR\n    Scratch : INT;\n  END_VAR\n  VAR_OUTPUT')
    const local = await write(CTL, text)
    expect(local.stderr).toBe('')
    expect(reviewPaths()).toEqual(['pous/function-blocks/Ctl.st'])
  })

  it('keeps a diagram that reads an in-out pin back (saved by an older editor) writable after a pin is added', async () => {
    const withInOut = (inputs: readonly string[]) =>
      ctl(inputs).replace('  VAR_OUTPUT', '  VAR_IN_OUT\n    S : INT;\n  END_VAR\n  VAR_OUTPUT')
    await run(`cat > ${CTL} <<'EOF'\n${withInOut(['A', 'B'])}EOF`)
    const vars = VARS.replace('    C1 : Ctl;', '    C1 : Ctl;\n    Num : INT;\n    Copy : BOOL;')
    const main = (call: string) =>
      `PROGRAM Main\n${vars}\n\n@c1 = C1:Ctl(${call})\n@copy = OUT Copy := @c1.Q\nEND_PROGRAM\n`
    await run(`cat > ${MAIN} <<'EOF'\n${main('A := Start, B := Stop, S := Num')}EOF`)
    expect(await session.acceptAll()).toBe(true)

    // The older editor drew an in-out pin on both sides, so a wire could read it back out of the block.
    const live = listProjectFiles(store).find((spec) => spec.path === 'pous/programs/Main.fbd')
    const rung = store.getState().fbdFlows.find((flow) => flow.name === 'Main')?.rung
    if (!live || !rung) throw new Error('Main has no diagram')
    const legacy = {
      ...rung,
      nodes: rung.nodes.map((node) => {
        if (node.id !== 'c1') return node
        const handles: unknown[] = Array.isArray(node.data.handles) ? node.data.handles : []
        const outputs: unknown[] = Array.isArray(node.data.outputHandles) ? node.data.outputHandles : []
        const inOutSide = { ...Object(outputs[0]), id: 'S' }
        return {
          ...node,
          data: { ...node.data, handles: [...handles, inOutSide], outputHandles: [...outputs, inOutSide] },
        }
      }),
      edges: rung.edges.map((edge) => (edge.source === 'c1' ? { ...edge, sourceHandle: 'S' } : edge)),
    }
    applyPouText(store, 'Main', fbdFileWithRung('Main', 'program', live.content, legacy))
    expect((await run(`cat ${MAIN}`)).stdout).toContain('@copy = OUT Copy := @c1.S')

    const added = await write(CTL, withInOut(['A', 'B', 'C']))
    expect(added.stderr).toContain(
      'pous/programs/Main.fbd changed: 1 block(s) of Ctl updated to its new pins; ' +
        '1 read(s) of an in-out pin of Ctl C1 now read what feeds the pin',
    )
    expect((await run(`cat ${MAIN}`)).stdout).toContain('@copy = OUT Copy := Num')
    expect((await write(MAIN, main('A := Start, B := Stop, C := Extra, S := Num'))).stderr).toBe('')
    const wired = (await run(`cat ${MAIN}`)).stdout
    expect(wired).not.toContain('READONLY')
    expect(wired).toMatch(/C := Extra AT \d+,\d+/)
    expect(await session.acceptAll()).toBe(true)
    expect((await run(`cat ${MAIN}`)).stdout).not.toContain('READONLY')
  })

  it('drops the diagram updates with the function block change when it is rejected', async () => {
    await write(CTL, ctl(['A', 'B', 'C']))
    expect(await session.rejectAll()).toBe(true)
    expect(reviewPaths()).toEqual([])
    expect(livePins('Main')).not.toContain('C')
  })
})

describe("the editors' update block, as the graphical editors call it", () => {
  beforeEach(async () => {
    await write(CTL, ctl(['A', 'Hold']))
    await session.rejectAll()
    // The user changes the function block; the diagrams keep the old block until the user updates it.
    applyPouText(store, 'Ctl', ctl(['A', 'Hold']))
  })

  it('rebuilds an FBD block under a new id, moves the wires that still have a pin and drops the others', () => {
    const { project, libraries, fbdFlows } = store.getState()
    const rung = fbdFlows.find((flow) => flow.name === 'Main')?.rung
    if (!rung) throw new Error('Main has no diagram')
    const block = rung.nodes.find((node) => node.id === 'c1')
    if (!block) throw new Error('c1 is missing')
    expect(blockDivergesFromDefinition(block, libraries.user, project.data.pous)).toBe(true)
    const update = updateFbdBlockToDefinition(
      rung,
      'c1',
      { pous: project.data.pous, userLibraries: libraries.user },
      { id: 'BLOCK_new', variable: { name: 'C1' } },
    )
    if (!update?.ok) throw new Error('the block was not updated')
    const rebuilt = update.nodes.find((node) => node.id === 'BLOCK_new')
    expect(update.nodes.some((node) => node.id === 'c1')).toBe(false)
    expect(placedBlockVariant(rebuilt?.data)?.variables.map((pin) => pin.name)).toEqual(['A', 'Hold', 'Q'])
    expect(rebuilt?.data.variable).toEqual({ name: 'C1' })
    expect(update.droppedPins).toEqual(['B'])
    expect(update.edges.filter((edge) => edge.target === 'BLOCK_new').map((edge) => edge.targetHandle)).toEqual(['A'])
    expect(update.edges.filter((edge) => edge.source === 'BLOCK_new').map((edge) => edge.sourceHandle)).toEqual(['Q'])
    if (rebuilt) expect(blockDivergesFromDefinition(rebuilt, libraries.user, project.data.pous)).toBe(false)
  })

  it('rebuilds a Ladder block, keeping the variables on pins that still exist and dropping the others', () => {
    const { project, libraries, ladderFlows } = store.getState()
    const rung = ladderFlows.find((flow) => flow.name === 'Lad')?.rungs[0]
    const block = rung?.nodes.find((node) => node.type === 'block')
    if (!rung || !block) throw new Error('Lad has no block')
    const update = updateLadderBlockToDefinition(
      rung,
      block.id,
      { pous: project.data.pous, userLibraries: libraries.user, labelSource: pouLabelSource(project.data, 'Lad') },
      { id: 'BLOCK_new', variable: { name: 'C1' } },
    )
    if (!update) throw new Error('the block was not updated')
    const rebuilt = update.nodes.find((node) => node.id === 'BLOCK_new')
    expect(placedBlockVariant(rebuilt?.data)?.variables.map((pin) => pin.name)).toEqual(['A', 'Hold', 'Q'])
    expect(update.droppedPins).toEqual(['B'])
    expect(update.edges.some((edge) => edge.source === block.id || edge.target === block.id)).toBe(false)
    expect(update.edges.filter((edge) => edge.target === 'BLOCK_new' && edge.targetHandle === 'A')).toHaveLength(1)
  })
})
