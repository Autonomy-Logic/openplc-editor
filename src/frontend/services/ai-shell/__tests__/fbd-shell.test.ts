// @vitest-environment node
import { applyPouText, listProjectFiles } from '@root/frontend/services/save-actions'
import type { OpenPLCStore } from '@root/frontend/store'
import type { FBDRungState } from '@root/frontend/store/slices/fbd/types'
import { createTestStore } from '@root/frontend/store/testing'

import { fbdFileWithRung } from '../fbd-file'
import { agentShellSession, AgentShellSession, endAgentShellSession } from '../session'

const MAIN = 'pous/programs/Main.fbd'

const DECLARATIONS = `  VAR
    Start : BOOL;
    Reset : BOOL;
    Run : BOOL;
    Lamp : BOOL;
    Count : INT;
    T0 : TON;
    C0 : CTU;
  END_VAR`

const BODY = [
  '@t0 = T0:TON(IN := Start, PT := T#2s)',
  '@c0 = C0:CTU(CU := @t0.Q, R := Reset, PV := 5)',
  '@lamp = OUT Lamp := @c0.Q',
  '@count = OUT Count := @c0.CV',
].join('\n')

let store: OpenPLCStore
let session: AgentShellSession

async function run(command: string) {
  const result = await session.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result
}

const diagram = (): FBDRungState | undefined => store.getState().fbdFlows.find((flow) => flow.name === 'Main')?.rung

/** The text without its positions. */
const bare = (text: string): string => text.replace(/ AT -?\d+,-?\d+/g, '')

async function writeBody(body: string) {
  return session.run(`cat > ${MAIN} <<'EOF'\nPROGRAM Main\n${DECLARATIONS}\n\n${body}\nEND_PROGRAM\nEOF`)
}

beforeEach(async () => {
  store = createTestStore()
  session = agentShellSession(store)
  await run('openplc pou create Main --type program --language fbd')
  await session.acceptAll()
})

afterEach(() => endAgentShellSession(store))

describe('FBD POUs in the agent shell', () => {
  it('shows an FBD POU as text and puts written elements in the diagram on accept', async () => {
    const empty = await run(`cat ${MAIN}`)
    expect(empty.stdout).toMatch(/^PROGRAM Main/)
    expect(empty.stdout).not.toContain('"nodes"')

    const write = await writeBody(BODY)
    expect(write.stderr).toBe('')
    expect(diagram()?.nodes ?? []).toHaveLength(0)
    expect(await session.acceptAll()).toBe(true)
    const types = (diagram()?.nodes ?? []).map((node) => node.type)
    expect(types.filter((type) => type === 'block')).toHaveLength(2)
    expect(types.filter((type) => type === 'output-variable')).toHaveLength(2)
    expect(types.filter((type) => type === 'input-variable')).toHaveLength(4)
    const { stdout } = await run(`cat ${MAIN}`)
    for (const line of BODY.split('\n')) expect(bare(stdout)).toContain(line)
    const lines = stdout.split('\n').filter((line) => line.startsWith('@'))
    expect(lines).toHaveLength(4)
    for (const line of lines) expect(line).toMatch(/ AT \d+,\d+$/)
    expect(lines[0]).toMatch(/^@t0 = T0:TON\(IN := Start AT \d+,\d+, PT := T#2s AT \d+,\d+\) AT \d+,\d+$/)
  })

  it('changes nothing when the file is written back as it reads, and puts an element where its AT says', async () => {
    await writeBody(BODY)
    await session.acceptAll()
    const before = diagram()?.nodes ?? []
    await run(`cat ${MAIN} > /tmp/main.fbd && cat /tmp/main.fbd > ${MAIN}`)
    expect(store.getState().aiShell.textChanges).toEqual([])
    await run(`sed -i -E 's/^(@lamp = .*) AT [0-9]+,[0-9]+$/\\1 AT 70,40/' ${MAIN}`)
    expect(await session.acceptAll()).toBe(true)
    const after = diagram()?.nodes ?? []
    expect(after.find((node) => node.id === 'lamp')?.position).toEqual({ x: 1120, y: 640 })
    const others = (nodes: typeof after) => nodes.filter((node) => node.id !== 'lamp')
    expect(others(after)).toEqual(others(before))
  })

  it('puts the elements of a drawn diagram on the grid when the file is written, its body unchanged included', async () => {
    await writeBody(BODY)
    await session.acceptAll()
    const live = listProjectFiles(store).find((spec) => spec.path === MAIN)
    const rung = diagram()
    if (!live || !rung) throw new Error('Main has no file')
    const drawn = {
      ...rung,
      nodes: rung.nodes.map((node) =>
        node.id === 't0' ? { ...node, position: { x: node.position.x + 5, y: node.position.y - 6 } } : node,
      ),
    }
    applyPouText(store, 'Main', fbdFileWithRung('Main', 'program', live.content, drawn))
    const before = diagram()?.nodes ?? []
    const body = (await run(`cat ${MAIN}`)).stdout
    expect(before.find((node) => node.id === 't0')?.position).toEqual({ x: 181, y: -6 })
    await run(`sed -i 's/    Run : BOOL;/    Run : BOOL;\\n    Extra : BOOL;/' ${MAIN}`)
    expect(await session.acceptAll()).toBe(true)
    const after = diagram()?.nodes ?? []
    expect(after.find((node) => node.id === 't0')?.position).toEqual({ x: 176, y: 0 })
    const others = (nodes: typeof after) => nodes.filter((node) => node.id !== 't0')
    expect(others(after)).toEqual(others(before))
    expect((await run(`cat ${MAIN}`)).stdout).toBe(
      body.replace('    Run : BOOL;', '    Run : BOOL;\n    Extra : BOOL;'),
    )
  })

  it('refuses a write that puts one element over another, naming both', async () => {
    await writeBody(BODY)
    await session.acceptAll()
    const refused = await session.run(`sed -i -E 's/^(@lamp = .*) AT [0-9]+,[0-9]+$/\\1 AT 31,1/' ${MAIN}`)
    expect(refused.exitCode).not.toBe(0)
    expect(refused.stderr).toMatch(
      /line \d+, column 1: @lamp at 31,1 \(size 8 x 2\) overlaps @c0 at 31,0 \(size [\d.]+ x [\d.]+\)/,
    )
    expect(store.getState().aiShell.textChanges).toEqual([])
  })

  it('rewires an existing pin and keeps every element where it was', async () => {
    await writeBody(BODY)
    await session.acceptAll()
    const before = new Map((diagram()?.nodes ?? []).map((node) => [node.id, node.position]))
    await run(`sed -i 's/R := Reset/R := @t0.Q/' ${MAIN}`)
    await session.acceptAll()
    const after = diagram()
    for (const node of after?.nodes ?? []) {
      const old = before.get(node.id)
      if (old) expect(node.position).toEqual(old)
    }
    expect(after?.edges.some((edge) => edge.target === 'c0' && edge.targetHandle === 'R' && edge.source === 't0')).toBe(
      true,
    )
    expect(bare((await run(`cat ${MAIN}`)).stdout)).toContain('@c0 = C0:CTU(CU := @t0.Q, R := @t0.Q, PV := 5)')
  })

  it('adds and deletes elements, laying new ones out below the diagram', async () => {
    await writeBody(BODY)
    await session.acceptAll()
    const bottom = Math.max(...(diagram()?.nodes ?? []).map((node) => node.position.y + (node.height ?? 0)))
    await run(`sed -i '/^@count = /d' ${MAIN}`)
    await run(`sed -i -E 's/^(@lamp = OUT Lamp := @c0.Q.*)$/\\1\\n@blink = OUT Run := @t0.Q/' ${MAIN}`)
    await session.acceptAll()
    const nodes = diagram()?.nodes ?? []
    expect(nodes.some((node) => node.id === 'count')).toBe(false)
    expect(nodes.find((node) => node.id === 'blink')?.position.y).toBeGreaterThan(bottom)
  })

  it('reviews the whole POU as one file and rejecting leaves the diagram as it was', async () => {
    await writeBody(BODY)
    await session.acceptAll()
    const before = JSON.stringify(diagram()?.nodes)
    await run(`sed -i 's/PV := 5/PV := 50/' ${MAIN}`)
    expect(store.getState().aiShell.textChanges.map((change) => change.path)).toEqual([MAIN])
    expect(store.getState().aiShell.textChanges[0].diagram).toBeDefined()
    expect(await session.rejectAll()).toBe(true)
    expect(JSON.stringify(diagram()?.nodes)).toBe(before)
  })

  it('refuses invalid text with the line and column in the file, and changes nothing', async () => {
    const result = await writeBody('@t0 = T0:TON(IN := Start, PT := T#2s)\n@lamp = OUT Lamp := @t0.QQ')
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('line 13, column 21: TON has no output pin QQ')
    expect(store.getState().aiShell.textChanges).toHaveLength(0)
  })

  it.each([
    [
      '@c0 = C0:CTU(CU := Start, R := !Reset, PV := 5)',
      "line 12, column 32: an FBD pin takes a variable, a literal or @element.PIN, not '!Reset'",
    ],
    ['@c0 = T0:CTU(CU := Start, PV := 5)', 'line 12, column 1: T0 is declared as TON, not CTU'],
    ['@o = OUT 5 := Start', 'line 12, column 10: OUT needs a variable to write to, not the literal 5'],
    ['@c = COMMENT "50\\% duty"', 'line 12, column 14: invalid string escape'],
  ])('refuses %j with its position in the file, and changes nothing', async (line, message) => {
    const result = await writeBody(line)
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain(message)
    expect(store.getState().aiShell.textChanges).toHaveLength(0)
  })

  it('reads a comment that quotes END_VAR or END_PROGRAM as a comment', async () => {
    const body = `${BODY}\n@note = COMMENT "declared before END_VAR, runs until END_PROGRAM"`
    const write = await writeBody(body)
    expect(write.stderr).toBe('')
    expect(await session.acceptAll()).toBe(true)
    expect((await run(`cat ${MAIN}`)).stdout).toContain(
      '@note = COMMENT "declared before END_VAR, runs until END_PROGRAM"',
    )
  })

  it('keeps the text id of every other element when one drawn in the editor is deleted', async () => {
    await writeBody(BODY)
    await session.acceptAll()
    const drawn = diagram()
    if (!drawn) throw new Error('no diagram')
    const editorId = (id: string): string => `NODE_3f2a9c1e-77b4-4d0a-9e51-${id.padStart(12, '0').slice(-12)}`
    store.getState().fbdFlowActions.setRung({
      editorName: 'Main',
      rung: {
        ...drawn,
        nodes: drawn.nodes.map((node) => ({ ...node, id: editorId(node.id) })),
        edges: drawn.edges.map((edge) => ({ ...edge, source: editorId(edge.source), target: editorId(edge.target) })),
      },
    })
    const before = (await run(`cat ${MAIN}`)).stdout.split('\n').filter((line) => line.startsWith('@'))
    expect(before).toHaveLength(4)
    const count = before.find((line) => line.includes('OUT Count'))
    if (!count) throw new Error('no Count line')
    await run(`sed -i '/OUT Count/d' ${MAIN}`)
    expect(await session.acceptAll()).toBe(true)
    const after = (await run(`cat ${MAIN}`)).stdout.split('\n').filter((line) => line.startsWith('@'))
    expect(after).toEqual(before.filter((line) => line !== count))
  })

  it('puts each comment above the lines it heads and reads it back before them', async () => {
    const lines = BODY.split('\n')
    const body = ['@c1 = COMMENT "1. Start delay"', ...lines.slice(0, 1), '@c2 = COMMENT "2. Count"', ...lines.slice(1)]
    const write = await writeBody(body.join('\n'))
    expect(write).toMatchObject({ stderr: '', exitCode: 0 })
    expect(await session.acceptAll()).toBe(true)
    const read = (await run(`cat ${MAIN}`)).stdout.split('\n').filter((line) => line.startsWith('@'))
    expect(read.map(bare)).toEqual(body)
    expect(read[0]).toBe('@c1 = COMMENT "1. Start delay" AT 0,0')
    expect((await run('openplc pou check Main')).stdout).not.toContain('comments far from the logic')
  })

  it('says on stderr, without failing, that a comment with no free place near its element went to the bottom', async () => {
    await writeBody(BODY)
    await session.acceptAll()
    const placed = (await run(`cat ${MAIN}`)).stdout.split('\n').filter((line) => line.startsWith('@'))
    const [x, y] = (/ AT (-?\d+),(-?\d+)$/.exec(placed[0]) ?? []).slice(1).map(Number)
    const drawn = diagram()
    if (!drawn) throw new Error('no diagram')
    const wall = {
      id: 'wall',
      type: 'comment',
      position: { x: (x - 60) * 16, y: (y - 40) * 16 },
      width: 100 * 16,
      height: 39 * 16,
      data: { content: 'wall' },
    }
    const live = listProjectFiles(store).find((spec) => spec.path === MAIN)
    if (!live) throw new Error('Main has no file')
    const walled = fbdFileWithRung('Main', 'program', live.content, { ...drawn, nodes: [...drawn.nodes, wall] })
    expect(applyPouText(store, 'Main', walled).success).toBe(true)
    const now = (await run(`cat ${MAIN}`)).stdout.split('\n').filter((line) => line.startsWith('@'))
    const head = now.findIndex((line) => line.startsWith('@t0 = '))
    const write = await writeBody(
      [...now.slice(0, head), '@note = COMMENT "Start delay"', ...now.slice(head)].join('\n'),
    )
    expect(write.exitCode).toBe(0)
    expect(write.stderr).toMatch(
      /^openplc: \/project\/pous\/programs\/Main\.fbd: note: @note: no free place above @t0, so the comment is at 0,\d+, below the diagram; place it with openplc pou move Main @note --above @id\n$/,
    )
    expect((await run(`cat ${MAIN}`)).stdout).toMatch(/@note = COMMENT "Start delay" AT 0,\d+\n/)
  })

  it('says on stderr, without failing, that a write changed the order elements with no ORDER run in', async () => {
    await writeBody(['@o1 = OUT Lamp := Start', '@o2 = OUT Run := Reset', '@o3 = OUT Count := 5'].join('\n'))
    await session.acceptAll()
    const lines = (await run(`cat ${MAIN}`)).stdout.split('\n').filter((line) => line.startsWith('@'))
    const same = await writeBody(lines.map((line) => line.replace('5 AT', '6 AT')).join('\n'))
    expect(same.stderr).toBe('')
    const write = await writeBody(['@o1 = OUT Lamp := Start', ...lines.slice(1)].join('\n'))
    expect(write.exitCode).toBe(0)
    expect(write.stderr).toBe(
      'openplc: /project/pous/programs/Main.fbd: note: elements with no ORDER run by position, and they now run in another order: @o2, @o3, @o1 (check with openplc pou st Main)\n',
    )
    expect((await run('openplc pou st Main')).stdout).toMatch(/Run := Reset;[^]*Count := 5;[^]*Lamp := Start;/)
  })

  it('refuses a block that grows over the element below it, and the one AT of a box line', async () => {
    await writeBody(['@b1 = AND(IN1 := Start, IN2 := Reset) AT 20,5', '@c1 = COMMENT "below" AT 20,13'].join('\n'))
    expect(await session.acceptAll()).toBe(true)
    const lines = (await run(`cat ${MAIN}`)).stdout.split('\n').filter((line) => line.startsWith('@'))
    const grown = await writeBody(
      lines.map((line) => line.replace(/, IN2 := Reset AT \S+\)/, ', IN2 := Reset, EN := Run)')).join('\n'),
    )
    expect(grown.exitCode).not.toBe(0)
    expect(grown.stderr).toMatch(/column 1: @b1 at 20,5 \(size [\d.]+ x [\d.]+\) overlaps @c1 at 20,13 /)
    expect((await session.run('openplc pou check Main')).exitCode).toBe(0)
    const lone = await writeBody([...lines, '@o1 = OUT Lamp := Start AT 0,0'].join('\n'))
    expect(lone.exitCode).not.toBe(0)
    expect(lone.stderr).toContain('this AT could be the position of the element or of its input box Start: write both')
    expect(store.getState().aiShell.textChanges).toEqual([])
  })

  it('gives an element its own node when its id is that of an input box drawn inside a pin', async () => {
    await writeBody(['@i1 = IN Start', '@b1 = AND(IN1 := @i1, IN2 := Reset)', '@o1 = OUT Lamp := @b1.OUT'].join('\n'))
    await session.acceptAll()
    const lines = (await run(`cat ${MAIN}`)).stdout.split('\n').filter((line) => line.startsWith('@'))
    expect(lines.join('\n')).not.toContain('@i1')
    expect((await writeBody([...lines, '@i1 = OUT Run := @b1.OUT'].join('\n'))).stderr).toBe('')
    await session.acceptAll()
    const ids = (diagram()?.nodes ?? []).map((node) => node.id)
    expect(new Set(ids).size).toBe(ids.length)
    const body = (await run(`cat ${MAIN}`)).stdout
    expect(body).not.toContain('READONLY')
    expect(bare(body)).toContain('@i1 = OUT Run := @b1.OUT')
  })
})
