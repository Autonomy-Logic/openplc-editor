import { emitFbdBody } from '@root/backend/shared/transpilers/st-transpiler/walker/fbd'
import type { FBDRungState } from '@root/middleware/shared/ports/types'
import { buildFbdFromText, type FbdTextContext, fbdToText } from '@root/frontend/store/slices/fbd/utils/fbd-text'
import { createTestStore } from '@root/frontend/store/testing'
import { parseFbd, printFbd } from '@root/frontend/utils/fbd-text/syntax'
import { createBlockSignatureResolver } from '@root/frontend/utils/PLC/xml-parser/block-signatures'

const context: FbdTextContext = {
  variables: [],
  resolveBlock: createBlockSignatureResolver([], createTestStore().getState().libraries.system, undefined),
}

function build(text: string, live?: FBDRungState): FBDRungState {
  const result = buildFbdFromText(parseFbd(text), context, live)
  if (!result.ok) throw result.error
  return result.rung
}

/** The ST of the body, temporaries numbered in order: their names carry node numeric ids. */
function st(rung: FBDRungState): string {
  const names = new Map<string, string>()
  const body = emitFbdBody({
    rung: {
      id: 'fbd',
      comment: rung.comment,
      nodes: rung.nodes.map((node) => ({
        id: node.id,
        type: node.type ?? '',
        position: node.position,
        data: node.data,
      })),
      edges: rung.edges.map(({ id, source, target, sourceHandle, targetHandle }) => ({
        id,
        source,
        target,
        sourceHandle,
        targetHandle,
      })),
    },
  }).bodySt
  return body.replace(/_TMP_([A-Za-z_]+?)\d{3,}/g, (name, kind: string) => {
    const known = names.get(name) ?? `_TMP_${kind}#${names.size + 1}`
    names.set(name, known)
    return known
  })
}

const textOf = (rung: FBDRungState): string => printFbd(fbdToText(rung, context, () => st(rung)))

const MIXED = [
  '@t0 = T0:TON(IN := Start, PT := T#5s)',
  '@c0 = C0:CTU(CU := @t0.Q, R := Reset, PV := 10)',
  '@add = ADD(IN1 := @c0.CV, IN2 := 1, IN3 := Offset)',
  '@o1 = OUT Count := @add.OUT',
  '@o2 = OUT Done := @c0.Q ORDER 1',
  '@k1 = CONNECTOR timer_done := @t0.Q',
  '@n1 = CONTINUATION timer_done',
  '@sel = SEL(G := @n1, IN0 := 0, IN1 := @add.OUT)',
  '@o3 = OUT Speed := @sel.OUT',
  '@c1 = COMMENT "count parts\\nand scale"',
].join('\n')

describe('FBD text form', () => {
  it('reads a built diagram back to the same text, in the order the compiler runs it', () => {
    const rung = build(MIXED)
    const text = textOf(rung)
    expect(text.split('\n')[0]).toBe('@n1 = CONTINUATION timer_done')
    expect(text).toContain('@o2 = OUT Done := @c0.Q ORDER 1')
    expect(text).toContain('@c0 = C0:CTU(CU := @t0.Q, R := Reset, PV := 10)')
    expect(text).toContain('@add = ADD(IN1 := @c0.CV, IN2 := 1, IN3 := Offset)')
    expect(textOf(build(text))).toBe(text)
    expect(st(build(text))).toBe(st(rung))
  })

  it('emits the ST a hand-made program expects', () => {
    const rung = build(['@t = T0:TON(IN := Start, PT := T#2s)', '@o = OUT Lamp := @t.Q'].join('\n'))
    const body = st(rung)
    expect(body).toContain('T0(IN := Start, PT := T#2s);')
    expect(body).toContain('Lamp := T0.Q;')
  })

  it('keeps every untouched node in place when one pin is rewired', () => {
    const rung = build(MIXED)
    const text = textOf(rung)
    const edited = build(text.replace('R := Reset', 'R := @t0.Q'), rung)
    const before = new Map(rung.nodes.map((node) => [node.id, node]))
    for (const node of edited.nodes) {
      const old = before.get(node.id)
      if (old) expect(node.position).toEqual(old.position)
    }
    expect(edited.nodes.filter((node) => !before.has(node.id))).toHaveLength(0)
    expect(edited.edges.some((edge) => edge.target === 'c0' && edge.targetHandle === 'R' && edge.source === 't0')).toBe(
      true,
    )
    expect(textOf(edited)).toContain('@c0 = C0:CTU(CU := @t0.Q, R := @t0.Q, PV := 10)')
  })

  it('places a new element below the diagram and runs it after the existing ones', () => {
    const rung = build(MIXED)
    const edited = build(`${textOf(rung)}\n@o9 = OUT Alarm := Run`, rung)
    const added = edited.nodes.find((node) => node.id === 'o9')
    const lowest = Math.max(...rung.nodes.map((node) => node.position.y + (node.height ?? 0)))
    expect(added?.position.y).toBeGreaterThan(lowest)
    const body = st(edited)
    expect(body.indexOf('Alarm :=')).toBeGreaterThan(body.indexOf('Speed :='))
  })

  it('changes a block type in place and deletes elements whose lines are gone', () => {
    const rung = build(MIXED)
    const text = textOf(rung)
      .replace('@t0 = T0:TON(IN := Start, PT := T#5s)', '@t0 = T0:TOF(IN := Start, PT := T#5s)')
      .split('\n')
      .filter((line) => !line.startsWith('@o3') && !line.startsWith('@sel'))
      .join('\n')
    const edited = build(text, rung)
    expect(edited.nodes.find((node) => node.id === 't0')?.position).toEqual(
      rung.nodes.find((node) => node.id === 't0')?.position,
    )
    expect(edited.nodes.some((node) => node.id === 'sel' || node.id === 'o3')).toBe(false)
    expect(st(edited)).toContain('T0(IN := Start, PT := T#5s);')
    expect(textOf(edited)).toContain('T0:TOF(')
  })

  it('reuses an input box that still feeds the same pin, fan-out included', () => {
    const rung = build(['@a = AND(IN1 := X, IN2 := Y)', '@o = OUT Q1 := @a.OUT'].join('\n'))
    const input = rung.edges.find((edge) => edge.target === 'a' && edge.targetHandle === 'IN1')?.source
    const edited = build(textOf(rung).replace('IN2 := Y', 'IN2 := Z'), rung)
    expect(edited.edges.find((edge) => edge.target === 'a' && edge.targetHandle === 'IN1')?.source).toBe(input)
    expect(st(edited)).toContain('AND(X, Z)')
  })

  it('turns on execution control with EN and wires ENO', () => {
    const rung = build(
      ['@m = MOVE(EN := Run, IN := 5)', '@o = OUT Value := @m.OUT', '@e = OUT Ok := @m.ENO'].join('\n'),
    )
    expect(textOf(rung)).toContain('@m = MOVE(EN := Run, IN := 5)')
    const bare = build('@m = MOVE(IN := 5, EN)\n@o = OUT Value := @m.OUT')
    expect(textOf(bare)).toContain('@m = MOVE(IN := 5, EN)')
  })

  it.each([
    ['@a = NOPE(IN := 1)', 'line 1, column 1: block type NOPE is not defined'],
    ['@a = TON(IN := 1)', 'line 1, column 1: TON is a function block: write Instance:TON(...)'],
    ['@a = X:ADD(IN1 := 1, IN2 := 2)', 'line 1, column 1: ADD is a function and takes no instance'],
    ['@a = T0:TON(IN := 1, PX := 2)', 'line 1, column 22: TON has no input pin PX'],
    ['@a = T0:TON(IN := @b.Q)', 'line 1, column 19: no element @b'],
    ['@a = T0:TON(IN := 1)\n@o = OUT Y := @a.QQ', 'line 2, column 15: TON has no output pin QQ'],
    ['@a = T0:TON(IN := 1)\n@o = OUT Y := @a', 'line 2, column 15: name the output of @a: @a.PIN'],
    ['@o = OUT Y := 1\n@p = OUT Z := @o', 'line 2, column 15: @o is an OUT and has no output'],
    ['@a = T0:TON(IN := 1, IN := 2)', 'line 1, column 22: pin IN is bound twice'],
    ['@a = T0:TON(IN := 1)\n@A = OUT Y := @a.Q', 'line 2, column 1: element @A is already defined on line 1'],
    ['@a = T0:TON(IN := 1', "line 1, column 20: expected ',', found end of line"],
    ['@o = OUT Motor Fast', 'line 1, column 10: a variable cannot contain spaces: Motor Fast'],
    ['o = OUT Y', "line 1, column 1: expected '@', found 'o'"],
  ])('refuses %j with its location', (text, message) => {
    const result = (() => {
      try {
        return buildFbdFromText(parseFbd(text), context, undefined)
      } catch (error) {
        return { ok: false as const, error }
      }
    })()
    expect(result.ok).toBe(false)
    if (!result.ok)
      expect(String(result.error instanceof Error ? result.error.message : result.error)).toContain(message)
  })

  it('shows a diagram the text cannot express as read-only Structured Text', () => {
    const rung = build('@a = AND(IN1 := X, IN2 := Y)\n@o = OUT Q1 := @a.OUT')
    const doubled = {
      ...rung,
      edges: [...rung.edges, { ...rung.edges[0], id: 'extra', source: rung.edges[1].source }],
    }
    const text = fbdToText(doubled, context, () => 'Q1 := AND(X, Y);')
    expect(text.kind).toBe('readonly')
    const printed = printFbd(text)
    expect(printed).toContain('(* READONLY: pin IN1 of a has two sources *)')
    expect(parseFbd(printed)).toEqual({
      kind: 'readonly',
      reason: 'pin IN1 of a has two sources',
      st: 'Q1 := AND(X, Y);',
    })
  })

  describe('random diagrams', () => {
    const BLOCKS: { type: string; fb: boolean; inputs: string[]; outputs: string[] }[] = [
      { type: 'TON', fb: true, inputs: ['IN', 'PT'], outputs: ['Q', 'ET'] },
      { type: 'CTU', fb: true, inputs: ['CU', 'R', 'PV'], outputs: ['Q', 'CV'] },
      { type: 'CTUD', fb: true, inputs: ['CU', 'CD', 'R', 'LD', 'PV'], outputs: ['QU', 'QD', 'CV'] },
      { type: 'SR', fb: true, inputs: ['S1', 'R'], outputs: ['Q1'] },
      { type: 'AND', fb: false, inputs: ['IN1', 'IN2', 'IN3'], outputs: ['OUT'] },
      { type: 'OR', fb: false, inputs: ['IN1', 'IN2'], outputs: ['OUT'] },
      { type: 'ADD', fb: false, inputs: ['IN1', 'IN2'], outputs: ['OUT'] },
      { type: 'SEL', fb: false, inputs: ['G', 'IN0', 'IN1'], outputs: ['OUT'] },
    ]

    function random(seed: number): () => number {
      let state = seed
      return () => {
        state = (state * 1103515245 + 12345) & 0x7fffffff
        return state / 0x7fffffff
      }
    }

    function diagram(seed: number): string {
      const next = random(seed)
      const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]
      const outputs: string[] = []
      const lines: string[] = []
      const source = () =>
        outputs.length > 0 && next() < 0.6 ? pick(outputs) : pick(['A', 'B', 'C', '1', 'T#1s', 'Run'])
      const elements = 2 + Math.floor(next() * 8)
      for (let index = 0; index < elements; index++) {
        const roll = next()
        if (roll < 0.6) {
          const block = pick(BLOCKS)
          const pins = block.inputs.filter(() => next() < 0.8).map((pin) => `${pin} := ${source()}`)
          const callee = block.fb ? `I${index}:${block.type}` : block.type
          const order = next() < 0.15 ? ` ORDER ${1 + Math.floor(next() * 3)}` : ''
          lines.push(`@b${index} = ${callee}(${pins.join(', ')})${order}`)
          outputs.push(...block.outputs.map((pin) => `@b${index}.${pin}`))
        } else if (roll < 0.85) {
          lines.push(`@o${index} = OUT V${index} := ${source()}`)
        } else if (roll < 0.95 && outputs.length > 0) {
          lines.push(`@k${index} = CONNECTOR L${index} := ${pick(outputs)}`, `@n${index} = CONTINUATION L${index}`)
          outputs.push(`@n${index}`)
        } else {
          lines.push(`@c${index} = COMMENT "note ${index}"`)
        }
      }
      return lines.join('\n')
    }

    for (let seed = 1; seed <= 300; seed++) {
      it(`seed ${seed} reads back to stable text and the same ST`, () => {
        const original = build(diagram(seed))
        const text = textOf(original)
        if (text.startsWith('(* READONLY')) throw new Error(`seed ${seed} is read-only:\n${text}\n${diagram(seed)}`)
        const rebuilt = build(text)
        if (textOf(rebuilt) !== text)
          throw new Error(`seed ${seed} reads back differently:\n${text}\n${textOf(rebuilt)}`)
        if (st(rebuilt) !== st(original)) throw new Error(`seed ${seed} emits different ST:\n${text}`)
        const kept = build(text, original)
        const sorted = (rung: FBDRungState) => JSON.stringify([...rung.nodes].sort((a, b) => a.id.localeCompare(b.id)))
        if (sorted(kept) !== sorted(original)) {
          throw new Error(`seed ${seed}: unchanged text moved or changed nodes`)
        }
      })
    }
  })
})

describe('layout of elements written as text', () => {
  const at = (rung: FBDRungState, id: string) => {
    const node = rung.nodes.find((candidate) => candidate.id === id)
    if (!node) throw new Error(`no element ${id}`)
    return { x: node.position.x, y: node.position.y, right: node.position.x + (node.width ?? 0) }
  }

  it('lays a chain of connected blocks out left to right on one line', () => {
    const rung = build(
      ['@a = AND(IN1 := Start, IN2 := Ready)', '@t = T0:TON(IN := @a.OUT, PT := T#5s)', '@o = OUT Done := @t.Q'].join(
        '\n',
      ),
    )
    expect(at(rung, 't').x).toBeGreaterThan(at(rung, 'a').right)
    expect(at(rung, 'o').x).toBeGreaterThan(at(rung, 't').right)
    expect(at(rung, 't').y).toBe(at(rung, 'a').y)
    const inputs = rung.nodes.filter((node) => node.type === 'input-variable')
    for (const input of inputs) expect(input.position.x).toBeLessThan(at(rung, 't').x)
  })

  it('starts an unconnected chain on a new row below, back at the left', () => {
    const rung = build(
      [
        '@a = AND(IN1 := Start, IN2 := Ready)',
        '@o = OUT Run := @a.OUT',
        '@s = SEL(G := Fast, IN0 := 10, IN1 := 20)',
        '@p = OUT Speed := @s.OUT',
      ].join('\n'),
    )
    const firstRow = Math.max(...['a', 'o'].map((id) => at(rung, id).y))
    expect(at(rung, 's').y).toBeGreaterThan(firstRow)
    expect(at(rung, 's').x).toBeLessThan(at(rung, 'o').x)
    expect(at(rung, 'p').x).toBeGreaterThan(at(rung, 's').right)
  })

  it('overlaps no two elements, and reads back in the order it was written', () => {
    const text = [
      '@latch = L0:SR(S1 := Start, R := Stop)',
      '@ready = AND(IN1 := @latch.Q1, IN2 := Full)',
      '@timer = T0:TON(IN := @ready.OUT, PT := T#30s)',
      '@mixing = OUT Mixing := @ready.OUT',
      '@count = C0:CTU(CU := @timer.Q, R := Reset, PV := 10)',
      '@done = OUT Done := @count.Q',
      '@speed = SEL(G := Mixing, IN0 := 0, IN1 := 1200)',
      '@speedOut = OUT Speed := @speed.OUT',
    ].join('\n')
    const rung = build(text)
    const boxes = rung.nodes.map((node) => ({
      id: node.id,
      left: node.position.x,
      top: node.position.y,
      right: node.position.x + (node.width ?? 0),
      bottom: node.position.y + (node.height ?? 0),
    }))
    for (const one of boxes) {
      for (const other of boxes) {
        if (one.id >= other.id) continue
        const apart =
          one.right <= other.left || other.right <= one.left || one.bottom <= other.top || other.bottom <= one.top
        expect(`${one.id}/${other.id} apart: ${String(apart)}`).toBe(`${one.id}/${other.id} apart: true`)
      }
    }
    const order = [...textOf(rung).matchAll(/^@(\w+) = (?!IN\b)/gm)].map((match) => match[1])
    expect(order.filter((id) => text.includes(`@${id} =`))).toEqual([
      'latch',
      'ready',
      'timer',
      'mixing',
      'count',
      'done',
      'speed',
      'speedOut',
    ])
    expect(at(rung, 'timer').y).toBe(at(rung, 'latch').y)
    expect(at(rung, 'speed').y).toBeGreaterThan(at(rung, 'count').y)
  })
})
