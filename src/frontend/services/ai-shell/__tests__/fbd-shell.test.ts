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
})
