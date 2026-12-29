// @vitest-environment node
import { applyPouText, listProjectFiles } from '@root/frontend/services/save-actions'
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'
import { drawnInstance, updateFbdBlockToDefinition } from '@root/frontend/store/slices/fbd/utils/update-block'
import { updateLadderBlockToDefinition } from '@root/frontend/store/slices/ladder/utils/update-block'
import { blockDivergesFromDefinition, placedBlockVariant } from '@root/frontend/utils/graphical/block-definition'

import { fbdBodySt, fbdFileWithRung } from '../fbd-file'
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

/** The node id, numeric id and execution order of the Ctl block in the live diagram of `pou`. */
function liveIdentity(pou: 'Main' | 'Lad'): { id: string; numericId: unknown; executionOrder: unknown } | undefined {
  const state = store.getState()
  const nodes =
    pou === 'Main'
      ? (state.fbdFlows.find((flow) => flow.name === pou)?.rung.nodes ?? [])
      : (state.ladderFlows.find((flow) => flow.name === pou)?.rungs.flatMap((rung) => rung.nodes) ?? [])
  const block = nodes.find((node) => node.type === 'block')
  return block && { id: block.id, numericId: block.data.numericId, executionOrder: block.data.executionOrder }
}

describe('the identity of a block the agent updates', () => {
  it('keeps the node id, numeric id and execution order of the FBD and Ladder blocks', async () => {
    const main = liveIdentity('Main')
    const lad = liveIdentity('Lad')
    expect(main?.id).toBe('c1')
    await write(CTL, ctl(['A', 'B', 'C']))
    expect(await session.acceptAll()).toBe(true)
    expect(livePins('Main')).toContain('C')
    expect(livePins('Lad')).toContain('C')
    expect(liveIdentity('Main')).toEqual(main)
    expect(liveIdentity('Lad')).toEqual(lad)
  })
})

describe("the editors' update block, the one function the badge and the agent call", () => {
  beforeEach(async () => {
    await write(CTL, ctl(['A', 'Hold']))
    await session.rejectAll()
    applyPouText(store, 'Ctl', ctl(['A', 'Hold']))
  })

  const context = (pouName: string) => {
    const { project, libraries } = store.getState()
    return { pouName, project: project.data, userLibraries: libraries.user }
  }

  it('rebuilds an FBD block under the same ids and order, moves the wires that still have a pin, drops the others', () => {
    const { project, libraries, fbdFlows } = store.getState()
    const rung = fbdFlows.find((flow) => flow.name === 'Main')?.rung
    if (!rung) throw new Error('Main has no diagram')
    const block = rung.nodes.find((node) => node.id === 'c1')
    if (!block) throw new Error('c1 is missing')
    const ordered = { ...rung, nodes: rung.nodes.map((node) => (node.id === 'c1' ? orderedBlock(node) : node)) }
    expect(blockDivergesFromDefinition(block, libraries.user, project.data.pous)).toBe(true)
    const update = updateFbdBlockToDefinition(ordered, 'c1', context('Main'))
    if (!update?.ok) throw new Error('the block was not updated')
    expect(update.nodes.map((node) => node.id)).toEqual(rung.nodes.map((node) => node.id))
    const rebuilt = update.nodes.find((node) => node.id === 'c1')
    expect(rebuilt?.data.numericId).toBe('77')
    expect(rebuilt?.data.executionOrder).toBe(3)
    expect(placedBlockVariant(rebuilt?.data)?.variables.map((pin) => pin.name)).toEqual(['A', 'Hold', 'Q'])
    expect(rebuilt?.data.variable).toMatchObject({ name: 'C1' })
    expect(update.droppedPins).toEqual(['B'])
    expect(update.edges.filter((edge) => edge.target === 'c1').map((edge) => edge.targetHandle)).toEqual(['A'])
    expect(update.edges.filter((edge) => edge.source === 'c1').map((edge) => edge.sourceHandle)).toEqual(['Q'])
    if (rebuilt) expect(blockDivergesFromDefinition(rebuilt, libraries.user, project.data.pous)).toBe(false)
    expect(
      updateFbdBlockToDefinition({ ...rung, nodes: update.nodes, edges: update.edges }, 'c1', context('Main')),
    ).toBe(undefined)
  })

  it('binds the drawn instance name of an FBD block that is not a variable of its POU', () => {
    const rung = store.getState().fbdFlows.find((flow) => flow.name === 'Main')?.rung
    if (!rung) throw new Error('Main has no diagram')
    const drawn = {
      ...rung,
      nodes: rung.nodes.map((node) =>
        node.id === 'c1' ? { ...node, data: { ...node.data, variable: { name: 'GlobalCtl' } } } : node,
      ),
    }
    const update = updateFbdBlockToDefinition(drawn, 'c1', context('Main'))
    if (!update?.ok) throw new Error('the block was not updated')
    expect(update.nodes.find((node) => node.id === 'c1')?.data.variable).toEqual({ name: 'GlobalCtl' })
  })

  it.each([
    ['keeps the id of a drawn instance', { id: 'g1', name: 'GlobalCtl' }, { id: 'g1', name: 'GlobalCtl' }],
    ['binds an empty name when the block draws an unnamed instance', { name: '' }, { name: '' }],
  ])('%s', (_title, variable, bound) => {
    const rung = store.getState().fbdFlows.find((flow) => flow.name === 'Main')?.rung
    if (!rung) throw new Error('Main has no diagram')
    const drawn = {
      ...rung,
      nodes: rung.nodes.map((node) => (node.id === 'c1' ? { ...node, data: { ...node.data, variable } } : node)),
    }
    const update = updateFbdBlockToDefinition(drawn, 'c1', context('Main'))
    if (!update?.ok) throw new Error('the block was not updated')
    expect(update.nodes.find((node) => node.id === 'c1')?.data.variable).toEqual(bound)
  })

  it.each([
    ['no instance', {}, { name: '' }],
    ['an instance that is not an object', { variable: 'C1' }, { name: '' }],
    ['a null instance', { variable: null }, { name: '' }],
    ['an instance with no name', { variable: { id: 'v1' } }, { name: '' }],
    ['an instance whose name is not text', { variable: { name: 5 } }, { name: '' }],
    ['an instance whose id is not text', { variable: { id: 7, name: 'C1' } }, { name: 'C1' }],
    ['a named instance with its id', { variable: { id: 'v1', name: 'C1' } }, { id: 'v1', name: 'C1' }],
  ])('reads the drawn instance of a block with %s', (_title, data, drawn) => {
    expect(drawnInstance(data)).toEqual(drawn)
  })

  it('refuses an FBD block whose in-out pin has two feeds, and leaves the diagram as it was', () => {
    const rung = store.getState().fbdFlows.find((flow) => flow.name === 'Main')?.rung
    if (!rung) throw new Error('Main has no diagram')
    const feedA = rung.edges.find((edge) => edge.target === 'c1' && edge.targetHandle === 'A')
    const feedB = rung.edges.find((edge) => edge.target === 'c1' && edge.targetHandle === 'B')
    if (!feedA || !feedB) throw new Error('c1 has no feeds on A and B')
    const twoFeeds = {
      ...rung,
      nodes: rung.nodes.map((node) => {
        const variant = placedBlockVariant(node.data)
        if (node.id !== 'c1' || !variant) return node
        const inOut = { ...variant.variables[0], name: 'S', class: 'inOut' }
        return { ...node, data: { ...node.data, variant: { ...variant, variables: [...variant.variables, inOut] } } }
      }),
      edges: [
        ...rung.edges,
        { ...feedA, id: 'feed-s-1', targetHandle: 'S' },
        { ...feedB, id: 'feed-s-2', targetHandle: 'S' },
      ],
    }
    const before = structuredClone(twoFeeds)
    const live = structuredClone(store.getState().fbdFlows)

    expect(updateFbdBlockToDefinition(twoFeeds, 'c1', context('Main'))).toEqual({
      ok: false,
      ambiguousInOutPins: ['S'],
    })
    expect(twoFeeds).toEqual(before)
    expect(store.getState().fbdFlows).toEqual(live)
  })

  it('drops a wire on a pin the old block does not have, and one with no pin name, and lists them', () => {
    const rung = store.getState().fbdFlows.find((flow) => flow.name === 'Main')?.rung
    if (!rung) throw new Error('Main has no diagram')
    const feedA = rung.edges.find((edge) => edge.target === 'c1' && edge.targetHandle === 'A')
    const readQ = rung.edges.find((edge) => edge.source === 'c1' && edge.sourceHandle === 'Q')
    if (!feedA || !readQ) throw new Error('c1 has no wires on A and Q')
    const stray = {
      ...rung,
      edges: [
        ...rung.edges,
        { ...feedA, id: 'stray-in', targetHandle: 'Ghost' },
        { ...readQ, id: 'stray-out', sourceHandle: null },
      ],
    }
    const update = updateFbdBlockToDefinition(stray, 'c1', context('Main'))
    if (!update?.ok) throw new Error('the block was not updated')
    expect([...update.droppedPins].sort()).toEqual(['', 'B', 'Ghost'])
    expect(update.edges.map((edge) => edge.id)).not.toEqual(expect.arrayContaining(['stray-in']))
    expect(update.edges.map((edge) => edge.id)).not.toEqual(expect.arrayContaining(['stray-out']))
  })

  /** `context` with the pins of Ctl named in `ids` carrying those variable ids. */
  const contextWithPinIds = (pouName: string, ids: Record<string, string>) => {
    const base = context(pouName)
    const pous = base.project.pous.map((pou) =>
      pou.name !== 'Ctl' || !pou.interface
        ? pou
        : {
            ...pou,
            interface: {
              ...pou.interface,
              variables: pou.interface.variables.map((pin) => (pin.name in ids ? { ...pin, id: ids[pin.name] } : pin)),
            },
          },
    )
    return { ...base, project: { ...base.project, pous } }
  }

  it('moves the wires of FBD pins renamed in the function block by their variable id', () => {
    const rung = store.getState().fbdFlows.find((flow) => flow.name === 'Main')?.rung
    if (!rung) throw new Error('Main has no diagram')
    const renamed = {
      nodes: rung.nodes.map((node) => {
        const variant = placedBlockVariant(node.data)
        if (node.id !== 'c1' || !variant) return node
        const variables = variant.variables.map((pin) =>
          pin.name === 'B'
            ? { ...pin, id: 'pin-hold' }
            : pin.name === 'Q'
              ? { ...pin, name: 'Done', id: 'pin-q' }
              : pin,
        )
        return { ...node, data: { ...node.data, variant: { ...variant, variables } } }
      }),
      edges: rung.edges.map((edge) =>
        edge.source === 'c1' && edge.sourceHandle === 'Q' ? { ...edge, sourceHandle: 'Done' } : edge,
      ),
    }
    const update = updateFbdBlockToDefinition(
      { ...rung, ...renamed },
      'c1',
      contextWithPinIds('Main', { Hold: 'pin-hold', Q: 'pin-q' }),
    )
    if (!update?.ok) throw new Error('the block was not updated')
    expect(update.droppedPins).toEqual([])
    expect(
      update.edges
        .filter((edge) => edge.target === 'c1')
        .map((edge) => edge.targetHandle)
        .sort(),
    ).toEqual(['A', 'Hold'])
    expect(update.edges.filter((edge) => edge.source === 'c1').map((edge) => edge.sourceHandle)).toEqual(['Q'])
  })

  it('leaves a Ladder block that already matches its function block alone', () => {
    const rung = store.getState().ladderFlows.find((flow) => flow.name === 'Lad')?.rungs[0]
    const block = rung?.nodes.find((node) => node.type === 'block')
    if (!rung || !block) throw new Error('Lad has no block')
    const update = updateLadderBlockToDefinition(rung, block.id, context('Lad'))
    if (!update) throw new Error('the block was not updated')
    const current = { ...rung, nodes: update.nodes, edges: update.edges }
    expect(updateLadderBlockToDefinition(current, block.id, context('Lad'))).toBeUndefined()
    expect(updateLadderBlockToDefinition(rung, 'no-such-block', context('Lad'))).toBeUndefined()
  })

  it('keeps the variable of a Ladder pin renamed in the function block, by its variable id', () => {
    const rung = store.getState().ladderFlows.find((flow) => flow.name === 'Lad')?.rungs[0]
    const block = rung?.nodes.find((node) => node.type === 'block')
    if (!rung || !block) throw new Error('Lad has no block')
    const connected: unknown[] = Array.isArray(block.data.connectedVariables) ? block.data.connectedVariables : []
    const tagged = connected.map((item) =>
      typeof item === 'object' && item !== null && 'handleId' in item && item.handleId === 'B'
        ? { ...item, handleTableId: 'pin-hold' }
        : item,
    )
    const renamed = {
      ...rung,
      nodes: rung.nodes.map((node) =>
        node.id === block.id ? { ...node, data: { ...node.data, connectedVariables: tagged } } : node,
      ),
    }
    const update = updateLadderBlockToDefinition(renamed, block.id, contextWithPinIds('Lad', { Hold: 'pin-hold' }))
    if (!update) throw new Error('the block was not updated')
    expect(update.droppedPins).toEqual([])
    const rebuilt = update.nodes.find((node) => node.id === block.id)
    const handles = (Array.isArray(rebuilt?.data.connectedVariables) ? rebuilt.data.connectedVariables : []).map(
      (item: unknown) => (typeof item === 'object' && item !== null && 'handleId' in item ? item.handleId : undefined),
    )
    expect(handles).toContain('Hold')
    expect(handles).not.toContain('B')
  })

  it('rebuilds a Ladder block under the same ids and order, keeping the variables on pins that still exist', () => {
    const { ladderFlows } = store.getState()
    const rung = ladderFlows.find((flow) => flow.name === 'Lad')?.rungs[0]
    const block = rung?.nodes.find((node) => node.type === 'block')
    if (!rung || !block) throw new Error('Lad has no block')
    const ordered = { ...rung, nodes: rung.nodes.map((node) => (node.id === block.id ? orderedBlock(node) : node)) }
    const update = updateLadderBlockToDefinition(ordered, block.id, context('Lad'))
    if (!update) throw new Error('the block was not updated')
    const elements = (nodes: readonly { id: string; type?: string }[]) =>
      nodes.filter((node) => node.type !== 'variable').map((node) => node.id)
    expect(elements(update.nodes)).toEqual(elements(rung.nodes))
    const rebuilt = update.nodes.find((node) => node.id === block.id)
    expect(rebuilt?.data.numericId).toBe('77')
    expect(rebuilt?.data.executionOrder).toBe(3)
    expect(rebuilt?.data.variable).toMatchObject({ name: 'C1' })
    expect(placedBlockVariant(rebuilt?.data)?.variables.map((pin) => pin.name)).toEqual(['A', 'Hold', 'Q'])
    expect(update.droppedPins).toEqual(['B'])
    expect(update.edges.filter((edge) => edge.target === block.id && edge.targetHandle === 'A')).toHaveLength(1)
    const elementIds = new Set(elements(rung.nodes))
    const chain = (edges: readonly { id: string; source: string; target: string }[]) =>
      edges
        .filter((edge) => elementIds.has(edge.source) && elementIds.has(edge.target))
        .filter((edge) => edge.source === block.id || edge.target === block.id)
        .map((edge) => edge.id)
    expect(chain(rung.edges)).toHaveLength(2)
    expect(chain(update.edges)).toEqual(chain(rung.edges))
  })

  it('keeps the branches of a Ladder block on pins that still exist and drops the branch of a removed pin', () => {
    const rung = store.getState().ladderFlows.find((flow) => flow.name === 'Lad')?.rungs[0]
    const block = rung?.nodes.find((node) => node.type === 'block')
    if (!rung || !block) throw new Error('Lad has no block')
    const branched = {
      ...rung,
      handleBranches: [
        { blockId: block.id, handleId: 'A', direction: 'input' as const, nodeIds: [] },
        { blockId: block.id, handleId: 'B', direction: 'input' as const, nodeIds: [] },
      ],
    }
    const update = updateLadderBlockToDefinition(branched, block.id, context('Lad'))
    if (!update) throw new Error('the block was not updated')
    expect(update.handleBranches?.map((branch) => branch.handleId)).toEqual(['A'])
    expect(update.droppedPins).toEqual(['B'])
  })

  it('binds the drawn instance name of a Ladder block that is not a variable of its POU', () => {
    const rung = store.getState().ladderFlows.find((flow) => flow.name === 'Lad')?.rungs[0]
    const block = rung?.nodes.find((node) => node.type === 'block')
    if (!rung || !block) throw new Error('Lad has no block')
    const drawn = {
      ...rung,
      nodes: rung.nodes.map((node) =>
        node.id === block.id ? { ...node, data: { ...node.data, variable: { name: 'GlobalCtl' } } } : node,
      ),
    }
    const update = updateLadderBlockToDefinition(drawn, block.id, context('Lad'))
    expect(update?.nodes.find((node) => node.id === block.id)?.data.variable).toEqual({ name: 'GlobalCtl' })
  })
})

describe('the execution order of an FBD program after an update', () => {
  it('emits the same Structured Text, in the same order, after its blocks are updated to a new pin', async () => {
    const vars = VARS.replace('    C1 : Ctl;', '    C1 : Ctl;\n    C2 : Ctl;')
    const main =
      `PROGRAM Main\n${vars}\n\n@c1 = C1:Ctl(A := Start, B := Stop)\n@c2 = C2:Ctl(A := Stop, B := Start)\n` +
      '@lamp = OUT Lamp := @c1.Q\n@extra = OUT Extra := @c2.Q\nEND_PROGRAM\n'
    await run(`cat > ${MAIN} <<'EOF'\n${main}EOF`)
    expect(await session.acceptAll()).toBe(true)
    const live = store.getState().fbdFlows.find((flow) => flow.name === 'Main')?.rung
    if (!live) throw new Error('Main has no diagram')
    const order: Record<string, number> = { c1: 2, c2: 1 }
    const rung = {
      ...live,
      nodes: live.nodes.map((node) =>
        node.id in order ? { ...node, data: { ...node.data, executionOrder: order[node.id] } } : node,
      ),
    }
    const before = fbdBodySt(rung)
    expect(before.indexOf('C2(')).toBeLessThan(before.indexOf('C1('))

    applyPouText(store, 'Ctl', ctl(['A', 'B', 'C']))
    const { project, libraries } = store.getState()
    const context = { pouName: 'Main', project: project.data, userLibraries: libraries.user }
    let updated = rung
    for (const id of ['c1', 'c2']) {
      const update = updateFbdBlockToDefinition(updated, id, context)
      if (!update?.ok) throw new Error(`${id} was not updated`)
      updated = { ...updated, nodes: update.nodes, edges: update.edges }
    }
    expect(updated.nodes.map((node) => placedBlockVariant(node.data)?.variables.length ?? 0)).toContain(4)
    expect(fbdBodySt(updated)).toBe(before)
    const unordered = updated.nodes.map((node) =>
      node.id in order ? { ...node, data: { ...node.data, executionOrder: 0 } } : node,
    )
    expect(fbdBodySt({ ...updated, nodes: unordered })).not.toBe(before)
  })
})

/** `node` with a numeric id and execution order other than the ones a fresh block gets. */
function orderedBlock<T extends { data: Record<string, unknown> }>(node: T): T {
  return { ...node, data: { ...node.data, numericId: '77', executionOrder: 3 } }
}
