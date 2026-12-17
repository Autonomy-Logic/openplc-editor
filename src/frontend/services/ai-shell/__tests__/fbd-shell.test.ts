// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import type { FBDRungState } from '@root/frontend/store/slices/fbd/types'
import { createTestStore } from '@root/frontend/store/testing'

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
    for (const line of BODY.split('\n')) expect(stdout).toContain(line)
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
    expect((await run(`cat ${MAIN}`)).stdout).toContain('@c0 = C0:CTU(CU := @t0.Q, R := @t0.Q, PV := 5)')
  })

  it('adds and deletes elements, laying new ones out below the diagram', async () => {
    await writeBody(BODY)
    await session.acceptAll()
    const bottom = Math.max(...(diagram()?.nodes ?? []).map((node) => node.position.y + (node.height ?? 0)))
    await run(`sed -i '/^@count = /d' ${MAIN}`)
    await run(`sed -i 's/^@lamp = OUT Lamp := @c0.Q$/@lamp = OUT Lamp := @c0.Q\\n@blink = OUT Run := @t0.Q/' ${MAIN}`)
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
})
