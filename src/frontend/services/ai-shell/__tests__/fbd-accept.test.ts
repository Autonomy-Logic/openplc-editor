// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'
import { parseGraphicalPouFromString } from '@root/frontend/utils/PLC/pou-text-parser'

import { applyPouText, listProjectFiles } from '../../save-actions'
import { fbdFileFromText, fbdRungOf } from '../fbd-file'
import { agentShellSession, AgentShellSession, endAgentShellSession } from '../session'

const PATH = 'pous/programs/F.fbd'

const DECLARATIONS = `  VAR
    Start : BOOL;
    Reset : BOOL;
    Run : BOOL;
    Lamp : BOOL;
    A : BOOL;
    B : BOOL;
    Count : INT;
    T0 : TON;
    C0 : CTU;
  END_VAR`

const BODY = [
  '@x1 = AND(IN1 := Run, IN2 := A)',
  '@x2 = OUT B := @x1.OUT',
  '@t0 = T0:TON(IN := Start, PT := T#2s)',
  '@c0 = C0:CTU(CU := @t0.Q, R := Reset, PV := 5)',
  '@lamp = OUT Lamp := @c0.Q',
  '@count = OUT Count := @c0.CV',
].join('\n')

let store: OpenPLCStore
let session: AgentShellSession

const savedFile = (from: OpenPLCStore): string =>
  listProjectFiles(from).find((spec) => spec.path === PATH)?.content ?? ''

/** Every node of a stored FBD file as `id @x,y`, sorted. */
const placed = (file: string): string[] =>
  fbdRungOf(parseGraphicalPouFromString(file, 'fbd', 'program').body.value)
    .nodes.map((node) => `${node.id} @${node.position.x},${node.position.y}`)
    .sort()

beforeEach(async () => {
  store = createTestStore()
  session = agentShellSession(store)
  expect((await session.run('openplc pou create F --type program --language fbd')).exitCode).toBe(0)
  expect(await session.acceptAll()).toBe(true)
  const built = fbdFileFromText(
    store,
    'F',
    'program',
    `PROGRAM F\n${DECLARATIONS}\n\n${BODY}\nEND_PROGRAM\n`,
    savedFile(store),
  )
  if (!built.ok) throw new Error(built.reason)
  // The live diagram gets node ids as the diagram editor makes them: `<TYPE>_<uuid>`.
  let live = built.content
  fbdRungOf(parseGraphicalPouFromString(built.content, 'fbd', 'program').body.value).nodes.forEach((node, index) => {
    const id = `${(node.type ?? 'node').toUpperCase()}_0000${String(index).padStart(4, '0')}-1111-2222-3333-444444444444`
    live = live.split(`"${node.id}"`).join(`"${id}"`)
  })
  expect(applyPouText(store, 'F', live).success).toBe(true)
  expect((await session.run(`sed -i '/AND(/d; /OUT B/d' ${PATH}`)).exitCode).toBe(0)
})

afterEach(() => endAgentShellSession(store))

describe('accepting a whole FBD file', () => {
  it.each([
    ['the file', () => session.acceptFile(PATH)],
    ['everything', () => session.acceptAll()],
  ])('puts the reviewed diagram in the project when accepting %s', async (_label, accept) => {
    const before = placed(savedFile(store))
    const reviewed = placed(savedFile(await session.overlay.shadowStore()))
    expect(reviewed.length).toBeGreaterThan(0)
    expect(reviewed.length).toBeLessThan(before.length)
    expect(reviewed.every((node) => /^[A-Z-]+_0000\d{4}-1111/.test(node))).toBe(true)

    expect(await accept()).toBe(true)
    expect(placed(savedFile(store))).toEqual(reviewed)
    expect(store.getState().aiShell.textChanges).toEqual([])
  })

  it('gives an element the agent added the id and place the review showed', async () => {
    const added = await session.run(`sed -i 's/^END_PROGRAM/@extra = OUT A := Run\\nEND_PROGRAM/' ${PATH}`)
    expect(added.stderr).toBe('')
    const reviewed = placed(savedFile(await session.overlay.shadowStore()))
    expect(reviewed.some((node) => !/_0000\d{4}-1111/.test(node))).toBe(true)
    expect(await session.acceptFile(PATH)).toBe(true)
    expect(placed(savedFile(store))).toEqual(reviewed)
  })
})
