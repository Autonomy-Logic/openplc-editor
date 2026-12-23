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
    Ready : BOOL;
    Done : BOOL;
    Lamp : BOOL;
    T0 : TON;
  END_VAR`

const BODY = ['@a = AND(IN1 := Start, IN2 := Ready)', '@t = T0:TON(IN := @a.OUT, PT := T#5s)', '@o = OUT Done := @t.Q']

let store: OpenPLCStore
let session: AgentShellSession

async function run(command: string) {
  const result = await session.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result
}

const diagram = (): FBDRungState => {
  const rung = store.getState().fbdFlows.find((flow) => flow.name === 'Main')?.rung
  if (!rung) throw new Error('Main has no diagram')
  return rung
}

const place = (id: string) => {
  const node = diagram().nodes.find((each) => each.id === id)
  if (!node) throw new Error(`no element ${id}`)
  return { x: node.position.x / 16, y: node.position.y / 16 }
}

async function writeBody(lines: string[]) {
  return session.run(`cat > ${MAIN} <<'EOF'\nPROGRAM Main\n${DECLARATIONS}\n\n${lines.join('\n')}\nEND_PROGRAM\nEOF`)
}

/** The body of the POU as the agent reads it, one line per element. */
async function body(): Promise<string[]> {
  const { stdout } = await run(`cat ${MAIN}`)
  return stdout.split('\n').filter((line) => line.startsWith('@'))
}

/** Changes the project's own diagram, as the user dragging an element does. */
function draw(change: (rung: FBDRungState) => FBDRungState): void {
  const live = listProjectFiles(store).find((spec) => spec.path === MAIN)
  if (!live) throw new Error('Main has no file')
  expect(applyPouText(store, 'Main', fbdFileWithRung('Main', 'program', live.content, change(diagram()))).success).toBe(
    true,
  )
}

const dragged = (id: string, dx: number, dy: number) => (rung: FBDRungState) => ({
  ...rung,
  nodes: rung.nodes.map((node) =>
    node.id === id ? { ...node, position: { x: node.position.x + dx, y: node.position.y + dy } } : node,
  ),
})

beforeEach(async () => {
  store = createTestStore()
  session = agentShellSession(store)
  await run('openplc pou create Main --type program --language fbd')
  await writeBody(BODY)
  expect(await session.acceptAll()).toBe(true)
})

afterEach(() => endAgentShellSession(store))

describe('openplc pou geometry', () => {
  it('lists every element with its position and size in grid units, input boxes included', async () => {
    const { stdout } = await run('openplc pou geometry main')
    const lines = stdout.trimEnd().split('\n')
    expect(lines[0]).toContain('FBD Main: 6 elements, in grid units (1 unit = 16 px)')
    expect(lines).toHaveLength(7)
    const { x, y } = place('t')
    expect(stdout).toMatch(new RegExp(`^@t +T0:TON +at ${x},${y} +size 3\\.75 x 7\\.5$`, 'm'))
    expect(stdout).toMatch(/^@o +OUT Done +at \d+,\d+ +size 8 x 2 +<- @t\.Q$/m)
    expect(stdout).toMatch(/^@i\w+ +IN Start +at \d+,\d+ +size 8 x 2 +-> @a\.IN1$/m)
  })

  it('gives the edges and the pins of the elements named', async () => {
    const { x, y } = place('t')
    const { stdout } = await run('openplc pou geometry Main @t o')
    const lines = stdout.trimEnd().split('\n')
    expect(lines[0]).toBe(`@t   T0:TON   at ${x},${y}   size 3.75 x 7.5   right ${x + 3.75}   bottom ${y + 7.5}`)
    expect(lines[1]).toBe(`  inputs    IN   at ${x},${y + 3}   PT   at ${x},${y + 6}`)
    expect(lines[2]).toBe(`  outputs   Q   at ${x + 3.75},${y + 3}   ET   at ${x + 3.75},${y + 6}`)
    expect(lines[3]).toMatch(/^@o {3}OUT Done {3}at \d+,\d+ {3}size 8 x 2 {3}right \d+ {3}bottom \d+$/)
    expect(lines[4]).toMatch(/^ {2}inputs {4}input-variable {3}at \d+,\d+$/)
    expect(lines).toHaveLength(5)
  })

  it('refuses a missing name, an unknown POU, a POU in another language and an unknown element', async () => {
    const missing = await session.run('openplc pou geometry')
    expect(missing.exitCode).toBe(2)
    expect(missing.stderr).toContain('usage: openplc pou geometry <pou> [@id ...]')
    const unknown = await session.run('openplc pou geometry Nope')
    expect(unknown.exitCode).toBe(1)
    expect(unknown.stderr).toContain('no POU named Nope; POUs: Main')
    await run('openplc pou create Seal --type program --language ld')
    await run('openplc pou create Calc --type function --language st')
    for (const [name, language] of [
      ['Seal', 'ld'],
      ['Calc', 'st'],
    ]) {
      for (const verb of ['geometry', 'check', 'align', 'move']) {
        const refused = await session.run(`openplc pou ${verb} ${name} @a --to 1,1`)
        expect(refused.exitCode).toBe(1)
        expect(refused.stderr).toContain(`${name} is written in ${language}: only an FBD POU has element positions`)
      }
    }
    const element = await session.run('openplc pou geometry Main @zz')
    expect(element.exitCode).toBe(1)
    expect(element.stderr).toContain('no element @zz in Main; elements: ')
    expect(element.stderr).toContain('@a, @t, @o')
    expect((await session.run('openplc pou geometry Main a.b.c')).exitCode).toBe(2)
  })
})

describe('openplc pou move', () => {
  it('shows layout commands run one after another on a diagram as one change to review', async () => {
    await run('openplc pou move Main @o --to 60,30')
    await run('openplc pou move Main @o --by 2,1')
    await run('openplc pou move Main @t --to 30,40')
    const summaries = () => store.getState().aiShell.changeItems.map((item) => item.summary)
    expect(summaries()).toEqual(['Change the layout of FBD Main (3 steps)'])
    await run('openplc pou rename Main Other')
    await run('openplc pou move Other @o --by 1,0')
    expect(summaries()).toHaveLength(3)
    await session.rejectAll()
    await run('openplc pou move Main @o --to 60,30')
    await run('openplc pou move Main @o --by 2,1')
    expect(await session.acceptAll()).toBe(true)
    expect(place('o')).toEqual({ x: 62, y: 31 })
    expect(summaries()).toEqual([])
  })

  it('moves an element to a position as a pending change the user reviews', async () => {
    const before = place('o')
    const moved = await run('openplc pou move Main @o --to 60,30')
    expect(moved.stdout).toContain(`@o OUT Done: ${before.x},${before.y} -> 60,30`)
    expect(moved.stdout).toContain('Move 1 element in FBD Main (pending review)')
    expect(place('o')).toEqual(before)
    expect((await body()).find((line) => line.startsWith('@o'))).toBe('@o = OUT Done := @t.Q AT 60,30')
    expect(store.getState().aiShell.changeItems.map((item) => item.summary)).toEqual(['Move 1 element in FBD Main'])
    expect(await session.acceptAll()).toBe(true)
    expect(place('o')).toEqual({ x: 60, y: 30 })
    const handles: unknown = diagram().nodes.find((node) => node.id === 'o')?.data.handles
    expect(JSON.stringify(handles)).toContain('"glbPosition":{"x":960,"y":496}')
  })

  it('leaves the project as it was when the move is rejected', async () => {
    const before = JSON.stringify(diagram())
    await run('openplc pou move Main @o --by 3,3')
    expect(await session.rejectAll()).toBe(true)
    expect(JSON.stringify(diagram())).toBe(before)
    expect((await body()).find((line) => line.startsWith('@o'))).toContain(`AT ${place('o').x},${place('o').y}`)
  })

  it('moves several elements together by an offset, negative included', async () => {
    const [a, t] = [place('a'), place('t')]
    await run('openplc pou move Main @a @t --by -2,40')
    await session.acceptAll()
    expect(place('a')).toEqual({ x: a.x - 2, y: a.y + 40 })
    expect(place('t')).toEqual({ x: t.x - 2, y: t.y + 40 })
  })

  it('moves a group to a position by its first element', async () => {
    const [t, o] = [place('t'), place('o')]
    await run('openplc pou move Main @t @o --to 50,50')
    await session.acceptAll()
    expect(place('t')).toEqual({ x: 50, y: 50 })
    expect(place('o')).toEqual({ x: 50 + o.x - t.x, y: 50 + o.y - t.y })
  })

  it('puts an element right of a pin, its own pin level with it at the standard gap', async () => {
    await run('openplc pou move Main @o --to 70,40')
    await run('openplc pou move Main @o --right-of @t.ET')
    await session.acceptAll()
    const t = place('t')
    expect(place('o')).toEqual({ x: Math.ceil(t.x + 3.75 + 4.5), y: t.y + 6 - 1 })
    await run('openplc pou move Main @o --right-of @t')
    await session.acceptAll()
    expect(place('o').y).toBe(t.y + 3 - 1)
  })

  it('puts an element left of a pin, and below and above another', async () => {
    const [box] = (await run('openplc pou geometry Main')).stdout.match(/@i\w+(?= +IN Ready)/) ?? []
    await run(`openplc pou move Main ${box} --by -6,9`)
    await run(`openplc pou move Main ${box} --left-of @a.IN2`)
    await session.acceptAll()
    const a = place('a')
    const { stdout } = await run(`openplc pou geometry Main ${box}`)
    expect(stdout).toContain(`at ${a.x - 3 - 8},${a.y + 6 - 1}`)
    await run('openplc pou move Main @o --below @t')
    await session.acceptAll()
    expect(place('o')).toEqual({ x: place('t').x, y: Math.ceil(place('t').y + 7.5 + 3) })
    await run('openplc pou move Main @o --above @t')
    await session.acceptAll()
    expect(place('o')).toEqual({ x: place('t').x, y: Math.floor(place('t').y - 3 - 2) })
  })

  it('makes room by shifting every element at or beyond a column or a row', async () => {
    const [a, t, o] = [place('a'), place('t'), place('o')]
    const shifted = await run(`openplc pou move Main --shift-right-of ${t.x} --by 5`)
    expect(shifted.stdout).toContain('Move 2 elements in FBD Main (pending review)')
    await session.acceptAll()
    expect(place('a')).toEqual(a)
    expect(place('t')).toEqual({ x: t.x + 5, y: t.y })
    expect(place('o')).toEqual({ x: o.x + 5, y: o.y })
    await run(`openplc pou move Main --shift-below ${o.y} --by 2`)
    await session.acceptAll()
    expect(place('o')).toEqual({ x: o.x + 5, y: o.y + 2 })
    expect(place('t')).toEqual({ x: t.x + 5, y: t.y })
  })

  it('refuses a move that makes two elements overlap, and changes nothing', async () => {
    const a = place('a')
    const refused = await session.run(`openplc pou move Main @o --to ${a.x + 1},${a.y + 1}`)
    expect(refused.exitCode).toBe(1)
    expect(refused.stderr).toMatch(
      /^openplc pou move: @o OUT Done at \d+,\d+ \(size 8 x 2\) would overlap @a AND at \d+,\d+ \(size [\d.]+ x [\d.]+\): nothing was moved\n$/,
    )
    expect(store.getState().aiShell.changeItems).toEqual([])
    expect((await body()).find((line) => line.startsWith('@o'))).toContain(`AT ${place('o').x},${place('o').y}`)
  })

  it('says when the elements with no ORDER run in another order after the move', async () => {
    await writeBody([...BODY, '@p = OUT Lamp := @t.Q'])
    await session.acceptAll()
    const quiet = await run('openplc pou move Main @p --by 1,0')
    expect(quiet.stdout).not.toContain('note:')
    const moved = await run('openplc pou move Main @p --to 0,-20')
    expect(moved.stdout).toMatch(
      /note: elements with no ORDER run by position, and they now run in another order: @p, /,
    )
    expect(moved.stdout).toContain('openplc pou st Main')
  })

  it.each([
    ['openplc pou move Main', 'name the elements to move'],
    ['openplc pou move Main @o', 'give exactly one of --to, --by'],
    ['openplc pou move Main @o --to 1,2 --by 1,1', 'give exactly one of --to, --by'],
    ['openplc pou move Main @o --to 1', "--to takes two whole numbers of grid units as x,y, not '1'"],
    ['openplc pou move Main @o --to 1.5,2', "--to takes two whole numbers of grid units as x,y, not '1.5,2'"],
    ['openplc pou move Main @o --by x,y', "--by takes two whole numbers of grid units as x,y, not 'x,y'"],
    ['openplc pou move Main @o --near @t', 'unknown option --near'],
    ['openplc pou move Main @o @o --by 1,1', '@o is named twice'],
    ['openplc pou move Main @o --right-of @o', '@o cannot be moved beside itself'],
    ['openplc pou move Main @o --below @t.Q', '--below takes an element, not a pin'],
    ['openplc pou move Main @o --shift-below 3 --by 2', '--shift-below takes --by <n> and no element id'],
    ['openplc pou move Main --shift-below 3', '--shift-below takes --by <n> and no element id'],
    ['openplc pou move Main --shift-right-of 3 --by 1,2', "--by takes a whole number of grid units, not '1,2'"],
    ['openplc pou move Main --shift-right-of x --by 1', "--shift-right-of takes a whole number of grid units, not 'x'"],
  ])('refuses %j as a usage error', async (command, message) => {
    const refused = await session.run(command)
    expect(refused.exitCode).toBe(2)
    expect(refused.stderr).toContain(message)
    expect(refused.stderr).toContain('usage: openplc pou move <pou> @id ...')
    expect(store.getState().aiShell.changeItems).toEqual([])
  })

  it('refuses a pin the element does not have, and an element that is not there', async () => {
    const pin = await session.run('openplc pou move Main @o --right-of @t.QQ')
    expect(pin.exitCode).toBe(1)
    expect(pin.stderr).toContain('@t T0:TON has no output pin QQ (outputs: Q, ET)')
    const input = await session.run('openplc pou move Main @a --left-of @t.Q')
    expect(input.stderr).toContain('@t T0:TON has no input pin Q (inputs: IN, PT)')
    const missing = await session.run('openplc pou move Main @zz --by 1,1')
    expect(missing.exitCode).toBe(1)
    expect(missing.stderr).toContain('no element @zz in Main')
  })
})

describe('openplc pou align', () => {
  it('puts every box back level with the pin it is wired to, at the standard gap', async () => {
    const home = place('o')
    const [box] = (await run('openplc pou geometry Main')).stdout.match(/@i\w+(?= +IN Ready)/) ?? []
    const boxHome = (await run(`openplc pou geometry Main ${box}`)).stdout.split('\n')[0]
    await run('openplc pou move Main @o --by 6,1')
    await run(`openplc pou move Main ${box} --by -4,-1`)
    await session.acceptAll()
    const aligned = await run('openplc pou align Main')
    expect(aligned.stdout).toContain(`@o OUT Done: ${home.x + 6},${home.y + 1} -> ${home.x},${home.y}`)
    expect(aligned.stdout).toContain(`${box} IN Ready: `)
    expect(aligned.stdout).toContain('Align 2 elements in FBD Main (pending review)')
    expect(place('o')).toEqual({ x: home.x + 6, y: home.y + 1 })
    await session.acceptAll()
    expect(place('o')).toEqual(home)
    expect((await run(`openplc pou geometry Main ${box}`)).stdout.split('\n')[0]).toBe(boxHome)
    const again = await run('openplc pou align Main')
    expect(again.stdout).toBe('every box is already in place\n')
    expect(store.getState().aiShell.changeItems).toEqual([])
  })

  it('aligns only the boxes named', async () => {
    const home = place('o')
    const [box] = (await run('openplc pou geometry Main')).stdout.match(/@i\w+(?= +IN Ready)/) ?? []
    await run('openplc pou move Main @o --by 6,1')
    await run(`openplc pou move Main ${box} --by -4,-1`)
    const aligned = await run('openplc pou align Main @o')
    expect(aligned.stdout).toContain('Align 1 element in FBD Main (pending review)')
    await session.acceptAll()
    expect(place('o')).toEqual(home)
    expect((await session.run('openplc pou check Main')).stdout).toContain(
      `${box} IN Ready is 1 above the line of @a.IN2`,
    )
  })

  it('puts a box below its place beside the pin it reads, and further left of the pin it feeds, when the place is taken', async () => {
    const home = place('o')
    const [box] = (await run('openplc pou geometry Main')).stdout.match(/@i\w+(?= +IN Ready)/) ?? []
    const boxHome = / at (-?\d+),(-?\d+) /.exec((await run(`openplc pou geometry Main ${box}`)).stdout)?.slice(1) ?? []
    await run('openplc pou move Main @o --by 20,5')
    await run(`openplc pou move Main ${box} --by 0,20`)
    const written = await writeBody([
      ...(await body()),
      `@c = COMMENT "here" AT ${home.x},${home.y - 1}`,
      `@d = COMMENT "there" AT ${boxHome[0]},${Number(boxHome[1]) - 1}`,
    ])
    expect(written.stderr).toBe('')
    await run('openplc pou align Main')
    await session.acceptAll()
    expect(place('o')).toEqual({ x: home.x, y: home.y + 3 })
    expect((await run(`openplc pou geometry Main ${box}`)).stdout).toContain(
      ` at ${Number(boxHome[0]) - 11},${boxHome[1]} `,
    )
    expect((await run('openplc pou align Main')).stdout).toBe('every box is already in place\n')
  })

  it('finds every box of a diagram just written in place, boxes wired to boxes included', async () => {
    await writeBody([
      ...BODY,
      '@p = OUT Lamp := Start',
      '@k = CONNECTOR c := Ready',
      '@n = CONTINUATION c',
      '@q = OUT Done := @n',
      '@io = INOUT Lamp := Start',
      '@r = OUT Done := @io',
      '@s = OUT Lamp := @t.Q',
    ])
    await session.acceptAll()
    expect((await run('openplc pou align Main')).stdout).toBe(
      'skipped @s OUT Lamp: there it would run in another order (elements with no ORDER run by position; to put it there all the same: openplc pou align Main @s)\nevery box is already in place\n',
    )
    expect((await session.run('openplc pou check Main')).stdout).toContain('result: no layout problem')
  })

  it.each([
    ['@p = OUT Lamp := Start', 'IN Start'],
    ['@p = CONNECTOR c := Start', 'IN Start'],
    ['@n = CONTINUATION c\n@p = OUT Lamp := @n', '@n CONTINUATION c'],
  ])('brings the box that feeds %j beside it in one run, and moves nothing in the next', async (lines, fed) => {
    await writeBody([...BODY, ...lines.split('\n')])
    await session.acceptAll()
    const before = place('p')
    await run('openplc pou move Main @p --by 5,3')
    await session.acceptAll()
    const aligned = await run('openplc pou align Main')
    expect(aligned.stdout).toContain(`${fed}: `)
    expect(aligned.stdout).toContain('Align 1 element in FBD Main (pending review)')
    await session.acceptAll()
    expect(place('p')).toEqual({ x: before.x + 5, y: before.y + 3 })
    expect((await run('openplc pou align Main')).stdout).toBe('every box is already in place\n')
    expect((await session.run('openplc pou check Main')).stdout).toContain('boxes off the line of their pin: none')
  })

  it('places an in-out box by the pin it reads, and what reads a box 3 units right of it', async () => {
    await writeBody([
      ...BODY,
      '@io = INOUT Lamp := @t.ET',
      '@r = OUT Done := @io',
      '@u = INOUT Ready',
      '@v = OUT Done := @u',
    ])
    await session.acceptAll()
    const io = place('io')
    const u = place('u')
    expect(place('r')).toEqual({ x: io.x + 8 + 3, y: io.y })
    expect(place('v')).toEqual({ x: u.x + 8 + 3, y: u.y })
    await run('openplc pou move Main @io --by 0,-1')
    await run('openplc pou move Main @v --by 3,0')
    await session.acceptAll()
    const aligned = await run('openplc pou align Main')
    expect(aligned.stdout).toContain(`@io INOUT Lamp: ${io.x},${io.y - 1} -> ${io.x},${io.y}`)
    expect(aligned.stdout).toContain(`@v OUT Done: ${u.x + 14},${u.y} -> ${u.x + 11},${u.y}`)
    expect(aligned.stdout).toContain(
      'skipped @u INOUT Ready: it reads no pin, and what it feeds is placed by it (place it with openplc pou move Main @u ...)',
    )
    expect(aligned.stdout).toContain('Align 2 elements in FBD Main (pending review)')
    await session.acceptAll()
    expect(place('u')).toEqual(u)
    expect(place('r')).toEqual({ x: io.x + 8 + 3, y: io.y })
    const again = await run('openplc pou align Main')
    expect(again.stdout).toContain('skipped @u INOUT Ready')
    expect(again.stdout).toContain('every box is already in place\n')
  })

  it('leaves a box where aligning every box would change the run order, and moves it when it is named', async () => {
    await writeBody([...BODY, '@p = OUT Lamp := @t.Q'])
    await session.acceptAll()
    const home = place('p')
    await run('openplc pou move Main @p --to 0,-20')
    await session.acceptAll()
    const aligned = await run('openplc pou align Main')
    expect(aligned.stdout).toBe(
      'skipped @p OUT Lamp: there it would run in another order (elements with no ORDER run by position; to put it there all the same: openplc pou align Main @p)\nevery box is already in place\n',
    )
    expect(store.getState().aiShell.changeItems).toEqual([])
    const named = await run('openplc pou align Main @p')
    expect(named.stdout).toContain(`@p OUT Lamp: 0,-20 -> ${home.x},${home.y}`)
    expect(named.stdout).toMatch(
      /note: elements with no ORDER run by position, and they now run in another order: .*@o, @p \(/,
    )
    await session.acceptAll()
    expect(place('p')).toEqual(home)
    expect((await run('openplc pou align Main')).stdout).toBe('every box is already in place\n')
  })

  it('skips a box wired to several pins or to none, and says so', async () => {
    await writeBody([...BODY, '@i = IN Start', '@k = AND(IN1 := @n, IN2 := @n)', '@n = CONTINUATION go'])
    await session.acceptAll()
    const aligned = await run('openplc pou align Main')
    expect(aligned.stdout).toContain(
      'skipped @i IN Start: it is not wired to a pin (place it with openplc pou move Main @i ...)',
    )
    expect(aligned.stdout).toContain(
      'skipped @n CONTINUATION go: it is wired to 2 pins (place it with openplc pou move Main @n ...)',
    )
  })

  it('refuses a block, an unknown element and an option', async () => {
    const block = await session.run('openplc pou align Main @t')
    expect(block.exitCode).toBe(1)
    expect(block.stderr).toContain(
      '@t T0:TON is not a variable box or a connector: place it with openplc pou move Main @t',
    )
    expect((await session.run('openplc pou align Main @zz')).exitCode).toBe(1)
    const option = await session.run('openplc pou align Main --all')
    expect(option.exitCode).toBe(2)
    expect(option.stderr).toContain('usage: openplc pou align <pou> [@id ...]')
  })
})

describe('openplc pou check', () => {
  it('reports no problem on a laid out diagram and lists its wires, longest first', async () => {
    await run('openplc pou move Main @o --by 30,0')
    const { stdout, exitCode } = await session.run('openplc pou check Main')
    expect(exitCode).toBe(0)
    expect(stdout).toContain('FBD Main: 6 elements, 5 wires, in grid units (1 unit = 16 px)')
    expect(stdout).toContain('overlapping elements: none')
    expect(stdout).toContain('boxes off the line of their pin: none')
    expect(stdout).toContain('elements off the grid: none')
    expect(stdout).toContain('result: no layout problem')
    const wires = stdout.split('\n').filter((line) => line.includes(' -> '))
    expect(wires).toHaveLength(5)
    expect(wires[0]).toMatch(/^ {2}@t\.Q -> @o\(Done\) +across 3[45](\.\d+)? +down 0 +length 3[45](\.\d+)?$/)
    const lengths = wires.map((line) => Number(/length (-?[\d.]+)/.exec(line)?.[1]))
    expect([...lengths].sort((a, b) => b - a)).toEqual(lengths)
    expect(wires.some((line) => /@i\w+\(Start\) -> @a\.IN1 +across 3 +down 0 +length 3$/.test(line))).toBe(true)
  })

  it('reports a box just off the line of its pin as a problem, with the fix', async () => {
    await run('openplc pou move Main @o --by 0,2')
    const { stdout, exitCode } = await session.run('openplc pou check Main')
    expect(exitCode).toBe(1)
    expect(stdout).toContain('boxes off the line of their pin (1):')
    expect(stdout).toContain('@o OUT Done is 2 below the line of @t.Q')
    expect(stdout).toContain('fix: openplc pou align Main')
    expect(stdout).toContain('result: 1 off the line of their pin')
    await run('openplc pou move Main @o --by 0,1')
    expect((await session.run('openplc pou check Main')).exitCode).toBe(0)
  })

  it('reports elements drawn over each other and elements off the grid', async () => {
    const a = diagram().nodes.find((node) => node.id === 'a')
    const o = diagram().nodes.find((node) => node.id === 'o')
    if (!a || !o) throw new Error('no elements')
    draw(dragged('o', a.position.x + 8 - o.position.x, a.position.y + 40 - o.position.y))
    draw(dragged('t', 5, 0))
    const { stdout, exitCode } = await session.run('openplc pou check Main')
    expect(exitCode).toBe(1)
    expect(stdout).toContain('overlapping elements (1):')
    expect(stdout).toMatch(
      /@a AND at \d+,\d+ \(size [\d.]+ x [\d.]+\) overlaps @o OUT Done at [\d.]+,[\d.]+ \(size 8 x 2\)/,
    )
    expect(stdout).toContain('elements off the grid (2):')
    expect(stdout).toMatch(/@t T0:TON at \d+\.31,\d+/)
    expect(stdout).toContain('result: 1 overlapping')
  })

  it('takes one POU and nothing else', async () => {
    expect((await session.run('openplc pou check')).exitCode).toBe(2)
    const extra = await session.run('openplc pou check Main @a')
    expect(extra.exitCode).toBe(2)
    expect(extra.stderr).toContain('usage: openplc pou check <pou>')
  })
})

describe('the layout commands and a diagram drawn by the user', () => {
  it('puts every element on the grid when one is moved', async () => {
    draw(dragged('t', 5, -6))
    const t = place('t')
    await run('openplc pou move Main @o --by 1,0')
    await session.acceptAll()
    expect(place('t')).toEqual({ x: Math.round(t.x) || 0, y: Math.round(t.y) || 0 })
  })

  it('moves an element of a diagram that already has an overlap elsewhere', async () => {
    const a = diagram().nodes.find((node) => node.id === 'a')
    const o = diagram().nodes.find((node) => node.id === 'o')
    if (!a || !o) throw new Error('no elements')
    draw(dragged('o', a.position.x + 16 - o.position.x, a.position.y + 48 - o.position.y))
    expect((await session.run('openplc pou move Main @t --by 10,10')).exitCode).toBe(0)
    expect((await session.run('openplc pou move Main @o --by 0,1')).exitCode).toBe(0)
  })
})

describe('comments in the layout commands', () => {
  const size = (id: string) => {
    const node = diagram().nodes.find((each) => each.id === id)
    if (!node) throw new Error(`no element ${id}`)
    return { width: (node.width ?? 0) / 16, height: (node.height ?? 0) / 16 }
  }

  it('moves a comment right above an element, their left edges level', async () => {
    await writeBody([...(await body()), '@c = COMMENT "Start delay" AT 0,60'])
    await session.acceptAll()
    const moved = await run('openplc pou move Main @c --above @t')
    expect(moved.stdout).toContain('Move 1 element in FBD Main (pending review)')
    await session.acceptAll()
    expect(place('c')).toEqual({ x: place('t').x, y: place('t').y - 1 - size('c').height })
    expect((await run(`cat ${MAIN}`)).stdout).toMatch(/@c = COMMENT "Start delay" AT \d+,-?\d+\n@t = /)
  })

  it('lists a comment far from every element in check, as information only, with the command that places it', async () => {
    await writeBody([...(await body()), '@c = COMMENT "Start delay" AT 0,60'])
    await session.acceptAll()
    const { stdout, exitCode } = await session.run('openplc pou check Main')
    expect(exitCode).toBe(0)
    expect(stdout).toContain('comments far from the logic (1, information only):')
    expect(stdout).toMatch(
      /^ {2}@c COMMENT at 0,60 is \d+(\.\d+)? from its nearest element, @a AND at \d+,\d+ \(size 5\.25 x 7\.5\)$/m,
    )
    expect(stdout).toContain('  fix: openplc pou move Main @comment --above @id (the element it describes)')
    expect(stdout).toContain('result: no layout problem')
    await run('openplc pou move Main @c --above @a')
    expect((await run('openplc pou check Main')).stdout).not.toContain('comments far from the logic')
  })
})

describe('openplc help', () => {
  it('lists the layout commands', async () => {
    const { stdout } = await run('openplc help pou')
    for (const usage of [
      'openplc pou geometry <pou> [@id ...]',
      'openplc pou check <pou>',
      'openplc pou align <pou> [@id ...]',
      'openplc pou move <pou> @id ... --to x,y | --by dx,dy | --right-of @id[.PIN] | --left-of @id[.PIN] | --below @id | --above @id',
      'openplc pou move <pou> --shift-right-of <column> --by <n> | --shift-below <row> --by <n>',
    ]) {
      expect(stdout).toContain(usage)
    }
    expect((await run('openplc help')).stdout).toContain('openplc pou geometry <pou>')
  })
})
