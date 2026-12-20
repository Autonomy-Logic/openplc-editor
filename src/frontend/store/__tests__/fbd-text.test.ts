import { emitFbdBody } from '@root/backend/shared/transpilers/st-transpiler/walker/fbd'
import type { FBDRungState, PLCVariable } from '@root/middleware/shared/ports/types'
import { ldSinkOrder } from '@root/middleware/shared/utils/ladder-layout'
import { alignBoxes, movedTo, overlappingPairs, unitPoint } from '@root/frontend/store/slices/fbd/utils/fbd-layout'
import { buildFbdFromText, type FbdTextContext, fbdToText } from '@root/frontend/store/slices/fbd/utils/fbd-text'
import { createTestStore } from '@root/frontend/store/testing'
import { isFbdId, parseFbd, printFbd } from '@root/frontend/utils/fbd-text/syntax'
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

/** The text without its positions. */
const bare = (text: string): string => text.replace(/ AT -?\d+,-?\d+/g, '')
const bareTextOf = (rung: FBDRungState): string => bare(textOf(rung))

/** A deterministic stand-in for the editor's UUIDs, so a failing case can be replayed. */
function uuid(seed: number, index: number): string {
  const hex = (value: number): string => (Math.imul(value + 1, 0x9e3779b1) >>> 0).toString(16).padStart(8, '0')
  const digits = `${hex(seed * 7919 + index)}${hex(index * 104729 + seed)}${hex(seed ^ (index << 8))}${hex(index + seed * 31)}`
  return `${digits.slice(0, 8)}-${digits.slice(8, 12)}-${digits.slice(12, 16)}-${digits.slice(16, 20)}-${digits.slice(20, 32)}`
}

/** The diagram with the ids the editor gives nodes it draws: `BLOCK_<uuid>`, `OUTPUT-VARIABLE_<uuid>`. */
function withEditorIds(rung: FBDRungState, seed = 1): FBDRungState {
  const renamed = new Map(
    rung.nodes.map((node, index) => [node.id, `${(node.type ?? 'node').toUpperCase()}_${uuid(seed, index)}`]),
  )
  const idOf = (id: string): string => renamed.get(id) ?? id
  return {
    ...rung,
    nodes: rung.nodes.map((node) => ({ ...node, id: idOf(node.id) })),
    edges: rung.edges.map((edge) => ({
      ...edge,
      id: `xy-edge__${idOf(edge.source)}${edge.sourceHandle ?? ''}-${idOf(edge.target)}${edge.targetHandle ?? ''}`,
      source: idOf(edge.source),
      target: idOf(edge.target),
    })),
  }
}

const withoutNode = (rung: FBDRungState, nodeId: string): FBDRungState => ({
  ...rung,
  nodes: rung.nodes.filter((node) => node.id !== nodeId),
  edges: rung.edges.filter((edge) => edge.source !== nodeId && edge.target !== nodeId),
})

const idsOf = (text: string): string[] => [...text.matchAll(/^@(\w+) = /gm)].map((match) => match[1])

const variable = (name: string, type: string): PLCVariable => ({
  name,
  class: 'local',
  type: { definition: 'derived', value: type },
  location: '',
  documentation: '',
  debug: false,
})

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
    expect(bare(text).split('\n')[0]).toBe('@n1 = CONTINUATION timer_done')
    expect(bare(text)).toContain('@o2 = OUT Done := @c0.Q ORDER 1')
    expect(bare(text)).toContain('@c0 = C0:CTU(CU := @t0.Q, R := Reset, PV := 10)')
    expect(bare(text)).toContain('@add = ADD(IN1 := @c0.CV, IN2 := 1, IN3 := Offset)')
    expect(textOf(build(text))).toBe(text)
    expect(st(build(text))).toBe(st(rung))
  })

  it('grows a MUX, whose inputs start at IN0, to the highest input written', () => {
    const text = ['@m = MUX(K := 3, IN0 := 25, IN1 := 12, IN2 := 7, IN3 := 13, IN4 := 42)', '@o = OUT Picked := @m.OUT']
    const rung = build(text.join('\n'))
    expect(bareTextOf(rung)).toContain(text[0])
    expect(st(rung)).toContain('MUX(3, 25, 12, 7, 13, 42)')
    expect(() => build('@m = MUX(K := 0, IN0 := 1, IN1 := 2)')).not.toThrow()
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
    const edited = build(text.replace(/R := Reset AT \S+,/, 'R := @t0.Q,'), rung)
    const before = new Map(rung.nodes.map((node) => [node.id, node]))
    for (const node of edited.nodes) {
      const old = before.get(node.id)
      if (old) expect(node.position).toEqual(old.position)
    }
    expect(edited.nodes.filter((node) => !before.has(node.id))).toHaveLength(0)
    expect(edited.edges.some((edge) => edge.target === 'c0' && edge.targetHandle === 'R' && edge.source === 't0')).toBe(
      true,
    )
    expect(bareTextOf(edited)).toContain('@c0 = C0:CTU(CU := @t0.Q, R := @t0.Q, PV := 10)')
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
      .replace('@t0 = T0:TON(', '@t0 = T0:TOF(')
      .split('\n')
      .filter((line) => !line.startsWith('@o3') && !line.startsWith('@sel'))
      .join('\n')
    const edited = build(text, rung)
    expect(edited.nodes.find((node) => node.id === 't0')?.position).toEqual(
      rung.nodes.find((node) => node.id === 't0')?.position,
    )
    expect(edited.nodes.some((node) => node.id === 'sel' || node.id === 'o3')).toBe(false)
    expect(st(edited)).toContain('T0(IN := Start, PT := T#5s);')
    expect(bareTextOf(edited)).toContain('T0:TOF(')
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
    expect(bareTextOf(rung)).toContain('@m = MOVE(EN := Run, IN := 5)')
    const enabled = build('@m = MOVE(IN := 5, EN)\n@o = OUT Value := @m.OUT')
    expect(bareTextOf(enabled)).toContain('@m = MOVE(IN := 5, EN)')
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
    [
      '@a = AND(IN1 := X, IN2 := !Stop)',
      "line 1, column 27: an FBD pin takes a variable, a literal or @element.PIN, not '!Stop'",
    ],
    ['@a = AND(IN1 := X & Y, IN2 := Z)', 'line 1, column 17: an FBD pin takes a variable, a literal or @element.PIN'],
    ['@a = AND(IN1 := (X), IN2 := Z)', 'line 1, column 17: an FBD pin takes a variable, a literal or @element.PIN'],
    ['@a = ADD(IN1 := LEN(X), IN2 := 1)', 'line 1, column 17: an FBD pin takes a variable, a literal or @element.PIN'],
    ['@o = OUT Y := NOT X', "line 1, column 15: an FBD pin takes a variable, a literal or @element.PIN, not 'NOT X'"],
    ['@k = CONNECTOR done := A & B', 'line 1, column 24: an FBD pin takes a variable, a literal or @element.PIN'],
    ['@i = IN A + B', "line 1, column 9: expected a variable or literal, found 'A + B'"],
    ['@o = OUT 5 := Start', 'line 1, column 10: OUT needs a variable to write to, not the literal 5'],
    ["@o = OUT 'text' := Start", "line 1, column 10: OUT needs a variable to write to, not the literal 'text'"],
    ['@o = INOUT T#1s := Start', 'line 1, column 12: INOUT needs a variable to write to, not the literal T#1s'],
    ['@o = OUT !Y := Start', "line 1, column 10: OUT needs a variable to write to, not '!Y'"],
    ['@c = COMMENT "50\\% duty"', 'line 1, column 14: invalid string escape'],
    ['@c = COMMENT "tab\there"', 'line 1, column 14: invalid string escape'],
    ['@c = COMMENT "open', 'line 1, column 14: expected a "quoted" comment'],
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

  it.each([
    ["@e = EQ(IN1 := 'a, b) $' c', IN2 := \"wide\")"],
    ['@e = EQ(IN1 := STRING#\'x y\', IN2 := WSTRING#"z")'],
    ['@t = T0:TON(IN := %IX0.0, PT := T#2s)'],
    ['@t = T0:TON(IN := TRUE, PT := TIME#1h30m_5.5s)'],
    ['@a = ADD(IN1 := INT#5, IN2 := -12, IN3 := 16#FF, IN4 := INT#16#1F)'],
    ['@a = ADD(IN1 := 1.5, IN2 := -2.5e3, IN3 := REAL#1.0E-3, IN4 := +7)'],
    ['@a = ADD(IN1 := table[3], IN2 := grid[i, j + 1].cell)'],
    ['@a = ADD(IN1 := machine.axis[2].speed, IN2 := %MW10)'],
    ['@e = EQ(IN1 := D#2024-01-31, IN2 := DT#2024-01-31-12:30:00)'],
  ])('takes the pin values of %j and reads them back as written', (line) => {
    const text = `${line}\n@o = OUT Result := @${line.slice(1, 2)}.${line.includes('TON') ? 'Q' : 'OUT'}`
    expect(bareTextOf(build(text))).toBe(text)
  })

  it('takes a literal or a variable in an IN box, and a field or an address as an OUT target', () => {
    const text = ['@i = IN T#5s', '@j = IN limits[2].high', '@o = OUT machine.lamp := Start', '@p = OUT %QX0.1 := Stop']
    expect(
      bareTextOf(build(text.join('\n')))
        .split('\n')
        .sort(),
    ).toEqual([...text].sort())
  })

  it('refuses an instance declared with another type than the block, at the element', () => {
    const declared: FbdTextContext = { ...context, variables: [variable('T0', 'TON'), variable('C0', 'CTU')] }
    const parsed = parseFbd('@t = T0:TON(IN := Start, PT := T#2s)\n@c = T0:CTU(CU := @t.Q, PV := 3)')
    const result = buildFbdFromText(parsed, declared, undefined)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.message).toBe('line 2, column 1: T0 is declared as TON, not CTU: use an instance of CTU')
    const lenient = buildFbdFromText(parsed, declared, undefined, { typeChecks: false })
    if (!lenient.ok) throw lenient.error
    expect(bare(printFbd(fbdToText(lenient.rung, declared, () => 'unexpected')))).toContain(
      '@c = T0:CTU(CU := @t.Q, PV := 3)',
    )
  })

  /** The diagram with the box or block that holds `from` renamed to `to`, as typing in the editor leaves it. */
  const retyped = (rung: FBDRungState, from: string, to: string): FBDRungState => ({
    ...rung,
    nodes: rung.nodes.map((node) =>
      JSON.stringify(node.data.variable).includes(`"${from}"`)
        ? { ...node, data: { ...node.data, variable: { name: to } } }
        : node,
    ),
  })

  const DRAWN = [
    '@t = T0:TON(IN := Start, PT := T#5s)',
    '@a = AND(IN1 := @t.Q, IN2 := Stop)',
    '@o = OUT Q1 := @a.OUT',
    '@k = CONNECTOR done := @t.Q',
    '@n = CONTINUATION done',
    '@p = OUT Q2 := @n',
    '@i = IN Spare',
  ].join('\n')

  it.each([
    ['an expression in an input box', 'Stop', '!Stop', 'IN2 := `!Stop`'],
    ['a call in an input box', 'Stop', 'NOT(man_mode)', 'IN2 := `NOT(man_mode)`'],
    ['an expression with a comma and a parenthesis', 'Stop', 'MAX(a, b))', 'IN2 := `MAX(a, b))`'],
    ['text with a back-tick and a backslash', 'Stop', 'a`b\\c', 'IN2 := `a\\`b\\\\c`'],
    ['an input box wired to a pin and left empty', 'Stop', '', 'IN2 := @'],
    ['an input box of its own left empty', 'Spare', '', '= IN ``'],
    ['an expression in an input box of its own', 'Spare', 'a + 1', '= IN `a + 1`'],
    ['an output box left empty', 'Q1', '', '@o = OUT `` := @a.OUT'],
    ['an output box that holds a literal', 'Q1', 'TRUE', '@o = OUT `TRUE` := @a.OUT'],
    ['an output box that holds an expression', 'Q1', 'a := b', '@o = OUT `a := b` := @a.OUT'],
    ['an instance name with a space', 'T0', 'my timer', '@t = `my timer`:TON('],
    ['a function block with no instance name', 'T0', '', '@t = ``:TON('],
  ])('reads %s as text between back-ticks, and builds the same diagram from it', (_, from, to, expected) => {
    const rung = retyped(build(DRAWN), from, to)
    const text = fbdToText(rung, context, () => 'unexpected')
    expect(text.kind).toBe('diagram')
    const printed = printFbd(text)
    expect(bare(printed)).toContain(expected)
    expect(printFbd(parseFbd(printed))).toBe(printed)
    expect(textOf(build(printed, rung))).toBe(printed)
    expect(st(build(printed))).toBe(st(rung))
  })

  it.each([
    ['left empty', '', '@k = CONNECTOR `` := @t.Q', '@n = CONTINUATION ``'],
    ['named with a space', 'step done', '@k = CONNECTOR `step done` := @t.Q', '@n = CONTINUATION `step done`'],
  ])(
    'reads a connector and its continuation %s, and builds the same diagram from them',
    (_, name, connector, continuation) => {
      const rung = retyped(build(DRAWN), 'done', name)
      const printed = textOf(rung)
      expect(bare(printed).split('\n')).toEqual(expect.arrayContaining([connector, continuation]))
      expect(textOf(build(printed, rung))).toBe(printed)
      expect(st(build(printed))).toBe(st(rung))
    },
  )

  it('prints values and names the grammar reads without back-ticks exactly as before', () => {
    expect(bareTextOf(build(DRAWN))).not.toContain('`')
    expect(bareTextOf(build(MIXED))).not.toContain('`')
  })

  it('reads a block dropped with no type chosen, which the editor names ???, and builds it again', () => {
    const pin = (name: string, pinClass: string) => ({
      name,
      class: pinClass,
      type: { definition: 'base-type', value: 'BOOL' },
    })
    const variant = {
      name: '???',
      type: 'function',
      variables: [pin('???', 'input'), pin('???', 'output')],
      documentation: '',
      extensible: false,
    }
    const text = '@b = `???`(`???` := Start)\n@o = OUT Lamp := @b.`???`'
    const drawn = buildFbdFromText(parseFbd(text), { ...context, resolveBlock: () => variant }, undefined)
    if (!drawn.ok) throw drawn.error
    expect(bareTextOf(drawn.rung)).toBe(text)
    const rewritten = buildFbdFromText(parseFbd(text.replace('Start', 'Stop')), context, drawn.rung)
    if (!rewritten.ok) throw rewritten.error
    expect(bareTextOf(rewritten.rung)).toBe(text.replace('Start', 'Stop'))
  })

  it('refuses back-ticked text that is not closed, and an empty one as a source', () => {
    expect(() => parseFbd('@a = AND(IN1 := `X, IN2 := Y)')).toThrow('back-ticked text is not closed')
    expect(() => parseFbd('@a = AND(IN1 := ``, IN2 := Y)')).toThrow('expected a source, found empty back-ticks')
  })

  describe('a block whose type the project no longer defines as drawn', () => {
    const custom = (pins: string[]) => ({
      name: 'Mixer',
      type: 'function-block',
      variables: [
        ...pins.map((pin) => ({ name: pin, class: 'input', type: { definition: 'base-type', value: 'BOOL' } })),
        { name: 'DONE', class: 'output', type: { definition: 'base-type', value: 'BOOL' } },
      ],
      documentation: '',
      extensible: false,
    })
    const having = (pins: string[]): FbdTextContext => ({
      ...context,
      resolveBlock: (type) => (type.toUpperCase() === 'MIXER' ? custom(pins) : context.resolveBlock(type)),
    })
    const text = '@m = M0:Mixer(RUN := Start, SLOW := Low, FAST := High)\n@o = OUT Ready := @m.DONE'
    const drawn = (): FBDRungState => {
      const built = buildFbdFromText(parseFbd(text), having(['RUN', 'SLOW', 'FAST']), undefined)
      if (!built.ok) throw built.error
      return built.rung
    }
    const edited = text.replace('High', 'Fastest')

    it('reads a block of a deleted POU as text, by the pins it is drawn with', () => {
      const rung = drawn()
      expect(bare(printFbd(fbdToText(rung, context, () => 'unexpected')))).toBe(text)
      expect(buildFbdFromText(parseFbd(edited), context, undefined).ok).toBe(false)
      const rewritten = buildFbdFromText(parseFbd(edited), context, rung)
      if (!rewritten.ok) throw rewritten.error
      expect(st(rewritten.rung)).toBe(st(rung).replace('High', 'Fastest'))
    })

    it('reads a block drawn with a pin its POU has since lost as text, and names the pin when it is rewritten', () => {
      const rung = drawn()
      const now = having(['RUN', 'SLOW'])
      expect(bare(printFbd(fbdToText(rung, now, () => 'unexpected')))).toBe(text)
      const rewritten = buildFbdFromText(parseFbd(edited), now, rung)
      expect(rewritten.ok).toBe(false)
      if (rewritten.ok) return
      expect(rewritten.error.reason).toContain('Mixer has no input pin FAST')
    })
  })

  describe('text ids of elements drawn in the editor', () => {
    const drawn = (): FBDRungState => withEditorIds(build(MIXED))

    it('gives every element a short identifier of its own, the same on every read', () => {
      const rung = drawn()
      const ids = idsOf(textOf(rung))
      expect(ids).toHaveLength(10)
      expect(new Set(ids.map((id) => id.toLowerCase())).size).toBe(ids.length)
      expect(ids.every(isFbdId)).toBe(true)
      expect(ids.filter((id) => id.length > 8)).toEqual([])
      expect(idsOf(textOf(rung))).toEqual(ids)
      const reversed = { ...rung, nodes: [...rung.nodes].reverse() }
      expect(textOf(reversed)).toBe(textOf(rung))
    })

    it('starts an id with the letter of its kind', () => {
      const text = bareTextOf(drawn())
      expect(text).toMatch(/^@b\w+ = T0:TON\(/m)
      expect(text).toMatch(/^@o\w+ = OUT Count := @b\w+\.OUT$/m)
      expect(text).toMatch(/^@k\w+ = CONNECTOR timer_done := @b\w+\.Q$/m)
      expect(text).toMatch(/^@n\w+ = CONTINUATION timer_done$/m)
      expect(text).toMatch(/^@c\w+ = COMMENT /m)
    })

    it('leaves the id of every other line unchanged when an element is deleted', () => {
      const rung = drawn()
      const before = textOf(rung).split('\n')
      for (const node of rung.nodes.filter((candidate) => candidate.type === 'output-variable')) {
        const after = textOf(withoutNode(rung, node.id)).split('\n')
        expect(after).toHaveLength(before.length - 1)
        expect(before.filter((line) => !after.includes(line))).toHaveLength(1)
        expect(after.filter((line) => !before.includes(line))).toEqual([])
      }
    })

    it('leaves the id of every line unchanged when an element is added', () => {
      const rung = drawn()
      const before = textOf(rung).split('\n')
      const edited = build(`${before.join('\n')}\n@alarm = OUT Alarm := Run`, rung)
      const after = textOf(edited).split('\n')
      expect(after.filter((line) => !before.includes(line)).map(bare)).toEqual(['@alarm = OUT Alarm := Run'])
      expect(before.filter((line) => !after.includes(line))).toEqual([])
    })

    it('keeps the own short id of a node, and takes more of the hash for an id that would repeat it', () => {
      const rung = drawn()
      const comment = rung.nodes.find((node) => node.type === 'comment')
      const block = rung.nodes.find((node) => node.type === 'block')
      if (!comment || !block) throw new Error('the diagram has no comment or no block')
      const [hashed] = idsOf(textOf({ ...rung, nodes: [block], edges: [] }))
      const clash = { ...rung, nodes: rung.nodes.map((node) => (node === comment ? { ...node, id: hashed } : node)) }
      const text = textOf(clash)
      expect(text).toContain(`@${hashed} = COMMENT `)
      const blockId = idsOf(text).find((id) => id !== hashed && id.startsWith(hashed))
      expect(blockId).toHaveLength(hashed.length + 1)
    })

    it('finds the drawn element again by its text id: an edit keeps every node, and its place', () => {
      const rung = drawn()
      const text = textOf(rung)
      const edited = build(text.replace('R := Reset', 'R := Clear').replace('IN3 := Offset', 'IN3 := 7'), rung)
      const before = new Map(rung.nodes.map((node) => [node.id, node.position]))
      const kept = edited.nodes.filter((node) => before.has(node.id))
      expect(kept).toHaveLength(rung.nodes.length - 2)
      for (const node of kept) expect(node.position).toEqual(before.get(node.id))
      expect(idsOf(textOf(edited))).toEqual(idsOf(text))
    })
  })

  it('shows a diagram the text cannot express as read-only Structured Text', () => {
    const rung = build('@a = AND(IN1 := X, IN2 := Y)\n@o = OUT Q1 := @a.OUT')
    const backwards = {
      ...rung,
      edges: [...rung.edges, { ...rung.edges[0], id: 'extra', source: 'o' }],
    }
    const text = fbdToText(backwards, context, () => 'Q1 := AND(X, Y);')
    expect(text.kind).toBe('readonly')
    const printed = printFbd(text)
    expect(printed).toContain('(* READONLY: a wire starts on an element with no output *)')
    expect(parseFbd(printed)).toEqual({
      kind: 'readonly',
      reason: 'a wire starts on an element with no output',
      st: 'Q1 := AND(X, Y);',
    })
  })

  describe('several wires into one pin, box or connector', () => {
    const sorted = (rung: FBDRungState) => JSON.stringify([...rung.nodes].sort((a, b) => a.id.localeCompare(b.id)))
    const HEAD = ['@t = T0:TON(IN := Start, PT := T#5s)', '@c = C0:CTU(CU := @t.Q, PV := 3)']

    it.each([
      ['two into an input of a function block', '@u = T1:TON(IN := @t.Q | Start, PT := T#1s)'],
      ['three into an input of a function block', '@u = C1:CTU(CU := @t.Q, R := @c.Q | Reset | @t.Q, PV := 3)'],
      ['two into an input of a function', '@u = SEL(G := @t.Q | @c.Q, IN0 := 1, IN1 := 2)'],
      ['two into an input of an extensible function', '@u = ADD(IN1 := A | B, IN2 := 2)'],
      ['three into an input of an extensible function', '@u = AND(IN1 := @t.Q | Start | @c.Q, IN2 := Stop)'],
      ['two into an input of a MUX', '@u = MUX(K := 1, IN0 := A | B, IN1 := @c.CV)'],
      ['two into EN', '@u = ADD(EN := Run | @t.Q, IN1 := 1, IN2 := 2)'],
      ['a box that also feeds other pins', '@u = AND(IN1 := Start | Stop, IN2 := Start)'],
      ['text between back-ticks', '@u = T1:TON(IN := `a OR b` | Start | `x | y`, PT := T#1s)'],
      ['the same output twice', '@u = T1:TON(IN := @t.Q | @t.Q, PT := T#1s)'],
      ['the same variable twice', '@u = T1:TON(IN := Start | Start, PT := T#1s)'],
    ])('keeps %s, in the order of the wires', (_, line) => {
      const text = [...HEAD, line].join('\n')
      const rung = build(text)
      expect(bareTextOf(rung)).toBe(text)
      expect(st(build(textOf(rung)))).toBe(st(rung))
      expect(sorted(build(text, rung))).toBe(sorted(rung))
      expect(build(text, rung).edges).toEqual(rung.edges)
      expect(new Set(rung.edges.map((edge) => edge.id)).size).toBe(rung.edges.length)
    })

    it.each([
      ['an output box', '@o = OUT Lamp := @t.Q | @c.Q | Manual'],
      ['a connector', '@k = CONNECTOR ready := @t.Q | Manual\n@o = OUT Lamp := @n'],
    ])('keeps several wires into %s, which the compiler joins with OR', (_, lines) => {
      const text = [...(lines.includes('@n') ? ['@n = CONTINUATION ready'] : []), ...HEAD, lines].join('\n')
      const rung = build(text)
      expect(bareTextOf(rung)).toBe(text)
      expect(st(rung)).toMatch(/Lamp := (?=.*T0\.Q)(?=.*Manual).* OR /)
      expect(st(build(textOf(rung)))).toBe(st(rung))
      expect(sorted(build(text, rung))).toBe(sorted(rung))
    })

    it('reads the wires of a pin in the order the diagram holds them', () => {
      const rung = build([...HEAD, '@o = OUT Lamp := @t.Q | @c.Q'].join('\n'))
      const [first, second] = rung.edges.filter((edge) => edge.target === 'o')
      const swapped = {
        ...rung,
        edges: rung.edges.map((edge) => (edge === first ? second : edge === second ? first : edge)),
      }
      expect(bareTextOf(swapped)).toContain('@o = OUT Lamp := @c.Q | @t.Q')
      expect(st(build(textOf(swapped)))).toBe(st(swapped))
      expect(build(textOf(swapped), swapped).edges).toEqual(swapped.edges)
    })

    it('reads a second wire drawn into a pin in the editor', () => {
      const rung = build('@a = AND(IN1 := X, IN2 := Y)\n@o = OUT Q1 := @a.OUT')
      const doubled = {
        ...rung,
        edges: [...rung.edges, { ...rung.edges[0], id: 'extra', source: rung.edges[1].source }],
      }
      const text = textOf(doubled)
      expect(bare(text)).toBe('@a = AND(IN1 := X | Y, IN2 := Y)\n@o = OUT Q1 := @a.OUT')
      expect(st(build(text))).toBe(st(doubled))
      expect(sorted(build(text, doubled))).toBe(sorted(doubled))
      const byId = (edges: FBDRungState['edges']) => [...edges].sort((one, other) => one.id.localeCompare(other.id))
      expect(byId(build(text, doubled).edges)).toEqual(byId(doubled.edges))
    })

    it('reads a block retyped in the editor, which leaves every wire on its first pin', () => {
      const rung = build('@s = SEL(G := Fast, IN0 := @n, IN1 := Fast)\n@n = CONTINUATION low\n@o = OUT Q1 := @s.OUT')
      const box = rung.edges.find((edge) => edge.target === 's' && edge.targetHandle === 'G')?.source
      const spare = rung.edges.find((edge) => edge.target === 's' && edge.targetHandle === 'IN1')?.source
      const retyped: FBDRungState = {
        ...rung,
        nodes: rung.nodes.filter((node) => node.id !== spare),
        edges: rung.edges.map((edge) =>
          edge.target === 's'
            ? { ...edge, source: edge.source === spare && box ? box : edge.source, targetHandle: 'G' }
            : edge,
        ),
      }
      const text = textOf(retyped)
      expect(bare(text)).toContain('@s = SEL(G := Fast | @n | Fast)')
      expect(st(build(text))).toBe(st(retyped))
      expect(sorted(build(text, retyped))).toBe(sorted(retyped))
      expect(build(text, retyped).edges).toEqual(retyped.edges)
    })

    it('keeps the boxes and wires of the sources an edit leaves on a pin', () => {
      const rung = build('@a = T0:TON(IN := X | Y | @n, PT := T#1s)\n@n = CONTINUATION go')
      const sourceOf = (state: FBDRungState, name: string) =>
        state.nodes.find((node) => JSON.stringify(node.data.variable).includes(`"${name}"`))
      const [, x, y] = /IN := (X AT \S+) \| (Y AT \S+) \| @n/.exec(textOf(rung)) ?? []
      const edited = build(textOf(rung).replace(`${x} | ${y} | @n`, `${y} | Z | ${x}`), rung)
      expect(bareTextOf(edited)).toContain('IN := Y | Z | X')
      expect(sourceOf(edited, 'X')).toEqual(sourceOf(rung, 'X'))
      expect(sourceOf(edited, 'Y')).toEqual(sourceOf(rung, 'Y'))
      const wire = (state: FBDRungState, name: string) =>
        state.edges.find((edge) => edge.source === sourceOf(state, name)?.id)
      expect(wire(edited, 'Y')).toEqual(wire(rung, 'Y'))
      expect(edited.edges.filter((edge) => edge.target === 'a' && edge.targetHandle === 'IN')).toHaveLength(3)
    })

    it('still refuses a pin written twice, and a | with nothing after it', () => {
      expect(() => parseFbd('@a = AND(IN1 := X, IN1 := Y)')).toThrow('pin IN1 is bound twice')
      expect(() => parseFbd('@a = AND(IN1 := X |, IN2 := Y)')).toThrow('expected a source')
      expect(() => parseFbd('@o = OUT Q := X |')).toThrow('expected a source')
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

    /** The ST with the operands of each OR sorted: the compiler orders them by name, and temporaries are named by id. */
    const anyOrder = (body: string): string =>
      body.replace(/[^\s(,]+(?: OR [^\s),;]+)+/g, (chain) => chain.split(' OR ').sort().join(' OR '))

    function diagram(seed: number): string {
      const next = random(seed)
      const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]
      const outputs: string[] = []
      const lines: string[] = []
      const one = () => (outputs.length > 0 && next() < 0.6 ? pick(outputs) : pick(['A', 'B', 'C', '1', 'T#1s', 'Run']))
      const source = () => (next() < 0.2 ? Array.from({ length: 2 + Math.floor(next() * 2) }, one).join(' | ') : one())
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

    /** Diagrams of boxes wired to boxes: IN and INOUT elements, a continuation with several readers, comments. */
    function boxDiagram(seed: number): string {
      const next = random(seed * 31 + 7)
      const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]
      const sources: string[] = []
      const lines: string[] = []
      const value = () => pick(['A', 'B', '1', 'Run'])
      const one = () => (sources.length > 0 && next() < 0.6 ? pick(sources) : value())
      const elements = 2 + Math.floor(next() * 9)
      for (let index = 0; index < elements; index++) {
        const roll = next()
        if (roll < 0.1) lines.push(`@c${index} = COMMENT "note ${index}"`)
        else if (roll < 0.25) {
          lines.push(`@i${index} = IN ${value()}`)
          sources.push(`@i${index}`)
        } else if (roll < 0.45) {
          lines.push(`@io${index} = INOUT V${index}${next() < 0.7 ? ` := ${one()}` : ''}`)
          sources.push(`@io${index}`)
        } else if (roll < 0.6) {
          lines.push(`@n${index} = CONTINUATION L${index}`)
          sources.push(`@n${index}`)
        } else if (roll < 0.7) lines.push(`@k${index} = CONNECTOR K${index} := ${one()}`)
        else if (roll < 0.85)
          lines.push(`@o${index} = OUT V${index} := ${next() < 0.2 ? `${one()} | ${one()}` : one()}`)
        else {
          lines.push(`@b${index} = AND(IN1 := ${one()}, IN2 := ${one()})${next() < 0.2 ? ' ORDER 1' : ''}`)
          sources.push(`@b${index}.OUT`)
        }
      }
      return lines.join('\n')
    }

    const SEEDS = 400

    /** Runs `check` for every seed and reports each seed that fails, with its error. */
    const everySeed = (check: (seed: number) => void): void => {
      const failures: string[] = []
      for (let seed = 1; seed <= SEEDS; seed++) {
        try {
          check(seed)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          failures.push(message.startsWith(`seed ${seed}`) ? message : `seed ${seed}: ${message}`)
        }
      }
      expect(failures).toEqual([])
    }

    const readsBackStable = (seed: number): void => {
      const original = build(diagram(seed))
      const text = textOf(original)
      if (text.startsWith('(* READONLY')) throw new Error(`seed ${seed} is read-only:\n${text}\n${diagram(seed)}`)
      const rebuilt = build(text)
      if (textOf(rebuilt) !== text) throw new Error(`seed ${seed} reads back differently:\n${text}\n${textOf(rebuilt)}`)
      if (anyOrder(st(rebuilt)) !== anyOrder(st(original))) throw new Error(`seed ${seed} emits different ST:\n${text}`)
      const kept = build(text, original)
      const sorted = (rung: FBDRungState) => JSON.stringify([...rung.nodes].sort((a, b) => a.id.localeCompare(b.id)))
      if (sorted(kept) !== sorted(original)) {
        throw new Error(`seed ${seed}: unchanged text moved or changed nodes`)
      }
    }

    const keepsIdsAndPlaces = (seed: number): void => {
      const next = random(seed + 5000)
      const original = withEditorIds(build(diagram(seed)), seed)
      const text = textOf(original)
      if (text.startsWith('(* READONLY')) throw new Error(`seed ${seed} is read-only:\n${text}`)
      const sorted = (rung: FBDRungState) => JSON.stringify([...rung.nodes].sort((a, b) => a.id.localeCompare(b.id)))
      if (sorted(build(text, original)) !== sorted(original)) {
        throw new Error(`seed ${seed}: unchanged text moved or changed nodes:\n${text}`)
      }

      const lines = text.split('\n')
      const unread = lines.filter((line) => {
        const id = idsOf(line)[0]
        return lines.every((other) => other === line || !new RegExp(`@${id}\\b`).test(other))
      })
      const deleted = unread[Math.floor(next() * unread.length)]
      const remaining = lines.filter((line) => line !== deleted)
      if (remaining.length === 0) return
      const edited = build(remaining.join('\n'), original)
      const before = new Map(original.nodes.map((node) => [node.id, node]))
      for (const node of edited.nodes) {
        const old = before.get(node.id)
        if (!old) throw new Error(`seed ${seed}: deleting ${deleted} made a new node ${node.id}`)
        if (JSON.stringify(node) !== JSON.stringify(old)) {
          throw new Error(`seed ${seed}: deleting ${deleted} moved or changed ${node.id}`)
        }
      }
      if (edited.nodes.length >= original.nodes.length) throw new Error(`seed ${seed}: nothing was deleted`)
      const reread = textOf(edited)
      // A comment prints before the line it is nearest to, so its line may move when another line goes.
      const logic = (all: readonly string[]): string => all.filter((line) => !/ = COMMENT /.test(line)).join('\n')
      const anyPlace = (all: readonly string[]): string => [...all].sort().join('\n')
      const rereadLines = reread.split('\n')
      if (logic(rereadLines) !== logic(remaining) || anyPlace(rereadLines) !== anyPlace(remaining)) {
        throw new Error(
          `seed ${seed}: after deleting ${deleted} the text reads\n${reread}\ninstead of\n${remaining.join('\n')}`,
        )
      }
      if (sorted(build(reread, edited)) !== sorted(edited)) {
        throw new Error(`seed ${seed}: re-applying the re-read text moved or changed nodes`)
      }
    }

    const generated = (seed: number): string => (seed % 2 === 1 ? diagram(seed) : boxDiagram(seed))
    const sinks = (nodes: FBDRungState['nodes']): string => ldSinkOrder([{ nodes }]).join(' ')
    const overlapping = (nodes: FBDRungState['nodes']): string[] =>
      overlappingPairs(nodes).map(([first, second]) => [first.id, second.id].sort().join('+'))

    /** Whether a comment sits right above the node: the layout keeps such a box where its comment is. */
    const headed = (rung: FBDRungState, id: string): boolean => {
      const node = rung.nodes.find((each) => each.id === id)
      return rung.nodes.some(
        (each) =>
          each.type === 'comment' &&
          node !== undefined &&
          each.position.x === node.position.x &&
          each.position.y + (each.height ?? 0) + 16 === node.position.y,
      )
    }

    const alignMovesNothing = (seed: number): void => {
      const text = generated(seed)
      const rung = build(text)
      const moved = alignBoxes(rung).moves.filter((move) => !headed(rung, move.id))
      if (moved.length > 0) {
        const all = moved.map((move) => `${move.id} ${unitPoint(move.from)} -> ${unitPoint(move.to)}`)
        throw new Error(`seed ${seed}: align moves ${all.join('; ')} in\n${textOf(rung)}`)
      }
      if (!text.includes('COMMENT') && alignBoxes(rung).moves.length > 0) throw new Error(`seed ${seed}: moved`)
    }

    const alignsOnce = (seed: number): void => {
      const next = random(seed + 9000)
      const rung = build(generated(seed))
      const scattered: FBDRungState = {
        ...rung,
        nodes: rung.nodes.map((node) =>
          next() < 0.5
            ? movedTo(node, {
                x: node.position.x + Math.round(next() * 16 - 8) * 16,
                y: node.position.y + Math.round(next() * 12 - 6) * 16,
              })
            : node,
        ),
      }
      const first = alignBoxes(scattered)
      const second = alignBoxes({ nodes: first.nodes, edges: scattered.edges })
      if (second.moves.length > 0) {
        const all = second.moves.map((move) => `${move.id} ${unitPoint(move.from)} -> ${unitPoint(move.to)}`)
        throw new Error(`seed ${seed}: a second align moves ${all.join('; ')}`)
      }
      if (sinks(first.nodes) !== sinks(scattered.nodes)) throw new Error(`seed ${seed}: align changed the run order`)
      const free = alignBoxes(scattered, undefined, false)
      if (alignBoxes({ nodes: free.nodes, edges: scattered.edges }, undefined, false).moves.length > 0) {
        throw new Error(`seed ${seed}: a second align that may change the run order moves a box`)
      }
      const before = new Set(overlapping(scattered.nodes))
      const made = overlapping(first.nodes).filter((pair) => !before.has(pair))
      if (made.length > 0) throw new Error(`seed ${seed}: align made ${made.join(', ')} overlap`)
    }

    it('every seed of boxes wired to boxes reads as text that, written back, changes nothing', () => {
      everySeed((seed) => {
        const original = build(boxDiagram(seed))
        const text = textOf(original)
        if (text.startsWith('(* READONLY')) throw new Error(`seed ${seed} is read-only:\n${text}`)
        const kept = build(text, original)
        const sorted = (rung: FBDRungState) => JSON.stringify([...rung.nodes].sort((a, b) => a.id.localeCompare(b.id)))
        if (sorted(kept) !== sorted(original)) throw new Error(`seed ${seed}: unchanged text moved or changed nodes`)
        if (textOf(kept) !== text) throw new Error(`seed ${seed} reads back differently:\n${text}\n${textOf(kept)}`)
      })
    })

    /** The diagram of `seed` with some input boxes of one variable merged into one box that feeds all their pins. */
    const fannedOut = (seed: number): FBDRungState => {
      const next = random(seed + 13000)
      const rung = build(generated(seed))
      const into = new Map<string, string>()
      const merged = new Map<string, string>()
      for (const node of rung.nodes) {
        if (node.type !== 'input-variable' || !rung.edges.some((edge) => edge.source === node.id)) continue
        const name = JSON.stringify(node.data.variable)
        const kept = into.get(name)
        if (kept === undefined) into.set(name, node.id)
        else if (next() < 0.7) merged.set(node.id, kept)
      }
      return {
        ...rung,
        nodes: rung.nodes.filter((node) => !merged.has(node.id)),
        edges: rung.edges.map((edge) => ({ ...edge, source: merged.get(edge.source) ?? edge.source })),
      }
    }

    it('every seed with input boxes fanned out reads back the same, with and without the live diagram', () => {
      let shared = 0
      everySeed((seed) => {
        const original = fannedOut(seed)
        const text = textOf(original)
        if (text.startsWith('(* READONLY')) throw new Error(`seed ${seed} is read-only:\n${text}`)
        const sorted = (rung: FBDRungState) => JSON.stringify([...rung.nodes].sort((a, b) => a.id.localeCompare(b.id)))
        const kept = build(text, original)
        if (sorted(kept) !== sorted(original)) throw new Error(`seed ${seed}: unchanged text moved or changed nodes`)
        const fresh = build(text)
        if (textOf(fresh) !== text) throw new Error(`seed ${seed} reads back differently:\n${text}\n${textOf(fresh)}`)
        if (fresh.nodes.length !== original.nodes.length) throw new Error(`seed ${seed}: ${text}\ndraws other boxes`)
        const kinds = new Map(original.nodes.map((node) => [node.id, node.type ?? '']))
        const onBoxLine = original.nodes.some((node) => {
          const wires = original.edges.filter((edge) => edge.source === node.id)
          return (
            node.type === 'input-variable' &&
            wires.length > 1 &&
            wires.some((edge) =>
              ['output-variable', 'inout-variable', 'connector'].includes(kinds.get(edge.target) ?? ''),
            )
          )
        })
        if (onBoxLine) shared++
      })
      expect(shared).toBeGreaterThan(20)
    })

    it('every seed: aligning a diagram just laid out moves nothing', () => {
      everySeed(alignMovesNothing)
    })

    it('every seed: a second align moves nothing, and align keeps the run order and makes no overlap', () => {
      everySeed(alignsOnce)
    })

    it('every seed reads back to stable text and the same ST', () => {
      everySeed(readsBackStable)
    })

    it('every seed drawn with editor ids: a deleted line leaves every other element its id and place', () => {
      everySeed(keepsIdsAndPlaces)
    })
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

  it('overlaps no two elements when pins take several wires', () => {
    const text = [
      '@go = CONTINUATION go',
      '@latch = L0:SR(S1 := Start | Jog | @go, R := Stop | Fault)',
      '@ready = AND(IN1 := @latch.Q1 | Force, IN2 := Full | @go | Bypass)',
      '@timer = T0:TON(IN := @ready.OUT | @latch.Q1, PT := T#30s)',
      '@done = OUT Done := @timer.Q | @ready.OUT | Manual | Test',
      '@k = CONNECTOR next := Manual | @timer.Q | Test',
    ].join('\n')
    const rung = build(text)
    expect(bareTextOf(rung)).toBe(text)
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
  })
})

describe('positions in the text form', () => {
  const CHAIN = [
    '@a = AND(IN1 := Start, IN2 := Ready)',
    '@t = T0:TON(IN := @a.OUT, PT := T#5s)',
    '@o = OUT Done := @t.Q',
  ]
  const node = (rung: FBDRungState, id: string) => {
    const found = rung.nodes.find((candidate) => candidate.id === id)
    if (!found) throw new Error(`no element ${id}`)
    return found
  }
  const boxOf = (rung: FBDRungState, name: string) => {
    const found = rung.nodes.find((candidate) => JSON.stringify(candidate.data.variable).includes(`"${name}"`))
    if (!found) throw new Error(`no box ${name}`)
    return found
  }
  const at = (rung: FBDRungState, id: string) => ({
    x: node(rung, id).position.x / 16,
    y: node(rung, id).position.y / 16,
  })
  const failure = (text: string, live?: FBDRungState): string => {
    try {
      const result = buildFbdFromText(parseFbd(text), context, live)
      return result.ok ? '' : result.error.message
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }
  const movedBy = (rung: FBDRungState, id: string, dx: number, dy: number): FBDRungState => ({
    ...rung,
    nodes: rung.nodes.map((each) =>
      each.id === id ? { ...each, position: { x: each.position.x + dx, y: each.position.y + dy } } : each,
    ),
  })

  it('reads and prints AT x,y last on a line, after ORDER, and after a variable or literal source', () => {
    const text = [
      '@t = T0:TON(IN := Start AT -4,3, PT := T#5s AT 2,6) ORDER 2 AT 13,1',
      '@o = OUT Done := @t.Q | Manual AT 20,9 ORDER 1 AT 30,3',
      '@i = IN Spare AT 0,-12',
      '@k = CONNECTOR done := @t.Q AT 30,8',
      '@n = CONTINUATION done AT 0,20',
      '@c = COMMENT "see AT 3,4" AT 0,30',
    ].join('\n')
    const parsed = parseFbd(text)
    expect(printFbd(parsed)).toBe(text)
    if (parsed.kind !== 'diagram') throw new Error('not a diagram')
    const [timer, out, , , , comment] = parsed.elements
    expect(timer).toMatchObject({ order: 2, place: { x: 13, y: 1 } })
    expect(timer.kind === 'block' && timer.pins[0].sources[0]).toMatchObject({ text: 'Start', place: { x: -4, y: 3 } })
    expect(out).toMatchObject({ order: 1, place: { x: 30, y: 3 } })
    expect(out.kind === 'out' && out.sources[1]).toMatchObject({ text: 'Manual', place: { x: 20, y: 9 } })
    expect(comment).toMatchObject({ text: 'see AT 3,4', place: { x: 0, y: 30 } })
    expect(parseFbd('@o = OUT Done := @t.Q AT 4, 5')).toEqual(parseFbd('@o = OUT Done := @t.Q AT 4,5'))
  })

  it('drops the position an input box leaves behind when an element takes its place on the pin', () => {
    const text = '@a = AND(IN1 := X AT 0,2, IN2 := Y AT 0,5) AT 11,0\n@b = AND(IN1 := @a.OUT AT 3,3, IN2 := Z) AT 30,0'
    expect(printFbd(parseFbd(text))).toBe(text.replace('@a.OUT AT 3,3', '@a.OUT'))
  })

  it('reads a line with no AT as an element the layout places', () => {
    const parsed = parseFbd('@t = T0:TON(IN := Start, PT := T#5s) ORDER 2')
    if (parsed.kind !== 'diagram') throw new Error('not a diagram')
    expect(parsed.elements[0].place).toBeUndefined()
    expect(parsed.elements[0].kind === 'block' && parsed.elements[0].pins[0].sources[0]).not.toHaveProperty('place')
  })

  it.each([
    ['@t = T0:TON(IN := Start AT 1.5,2)', 'line 1, column 25: a position is written AT x,y, in whole grid units'],
    ['@t = T0:TON(IN := Start AT 4)', 'a position is written AT x,y, in whole grid units'],
    ['@t = T0:TON(IN := Start) AT 4', 'a position is written AT x,y, in whole grid units'],
    ['@c = COMMENT "x" AT 1,2 AT 3,4', 'a position is written AT x,y, in whole grid units'],
  ])('refuses %j', (text, message) => {
    expect(failure(text)).toContain(message)
  })

  it('prints the position of every element and of every input box', () => {
    const lines = textOf(build(MIXED)).split('\n')
    for (const line of lines) expect(line).toMatch(/ AT -?\d+,-?\d+$/)
    const sources = lines.join(' ').match(/:= (?:Start|Reset|10|1|Offset|0|T#5s)\b[^)|]{0,9}/g) ?? []
    expect(sources).toHaveLength(7)
    for (const source of sources) expect(source).toMatch(/ AT -?\d+,-?\d+/)
  })

  it('lays a new diagram out on the grid, and builds the printed text into the same positions', () => {
    const rung = build(MIXED)
    for (const each of rung.nodes) {
      expect(each.position.x % 16).toBe(0)
      expect(each.position.y % 16).toBe(0)
    }
    const again = build(textOf(rung))
    const places = (state: FBDRungState) =>
      state.nodes.map((each) => `${each.type ?? ''} ${each.position.x},${each.position.y}`).sort()
    expect(places(again)).toEqual(places(rung))
    expect(textOf(again)).toBe(textOf(rung))
  })

  it('lays the output boxes of neighbouring pins out level with their pins', () => {
    const rung = build('@c = C0:CTU(CU := Start, PV := 5)\n@q = OUT Done := @c.Q\n@v = OUT Count := @c.CV')
    expect(at(rung, 'q').y).toBe(at(rung, 'c').y + 3 - 1)
    expect(at(rung, 'v').y).toBe(at(rung, 'c').y + 6 - 1)
    expect(at(rung, 'v').x).toBe(at(rung, 'q').x)
  })

  it('puts an element where its AT says, with the pins and the wires that follow it', () => {
    const rung = build(CHAIN.join('\n'))
    const text = textOf(rung).replace(/(@t = .*) AT \S+$/m, '$1 AT 40,20')
    const edited = build(text, rung)
    expect(at(edited, 't')).toEqual({ x: 40, y: 20 })
    const handles: unknown = node(edited, 't').data.handles
    expect(JSON.stringify(handles)).toContain('"glbPosition":{"x":640,"y":368}')
    expect(edited.edges).toEqual(rung.edges)
    for (const id of ['a', 'o']) expect(node(edited, id)).toEqual(node(rung, id))
    expect(textOf(edited).split('\n').sort()).toEqual(text.split('\n').sort())
  })

  it('prints an element off the grid at the nearest unit, and a write puts it there', () => {
    const rung = movedBy(build(CHAIN.join('\n')), 't', 5, -7)
    const before = build(CHAIN.join('\n'))
    expect(textOf(rung)).toBe(textOf(before))
    const written = build(textOf(rung), rung)
    expect(node(written, 't').position).toEqual(node(before, 't').position)
    for (const id of ['a', 'o']) expect(node(written, id)).toEqual(node(rung, id))
    const far = movedBy(before, 't', 9, 0)
    expect(textOf(far)).toMatch(new RegExp(`@t = .* AT ${at(before, 't').x + 1},${at(before, 't').y}$`, 'm'))
  })

  it('changes nothing when the text of a diagram on the grid is written back', () => {
    const rung = build(MIXED)
    const sorted = (state: FBDRungState) => JSON.stringify([...state.nodes].sort((a, b) => a.id.localeCompare(b.id)))
    expect(sorted(build(textOf(rung), rung))).toBe(sorted(rung))
    const wires = (state: FBDRungState) => [...state.edges].sort((a, b) => a.id.localeCompare(b.id))
    expect(wires(build(textOf(rung), rung))).toEqual(wires(rung))
  })

  it('puts an input box whose position was removed back beside the pin it feeds', () => {
    const rung = build(CHAIN.join('\n'))
    const home = boxOf(rung, 'Ready').position
    const away = movedBy(rung, boxOf(rung, 'Ready').id, -160, 96)
    expect(textOf(away)).not.toBe(textOf(rung))
    const edited = build(textOf(away).replace(/IN2 := Ready AT \S+\)/, 'IN2 := Ready)'), away)
    expect(boxOf(edited, 'Ready').id).toBe(boxOf(rung, 'Ready').id)
    expect(boxOf(edited, 'Ready').position).toEqual(home)
    expect(node(edited, 'a')).toEqual(node(away, 'a'))
  })

  it('moves a re-placed input box further left when its place beside the pin is taken', () => {
    const rung = build(CHAIN.join('\n'))
    const home = boxOf(rung, 'Ready').position
    const text = textOf(rung).replace(/IN2 := Ready AT \S+\)/, 'IN2 := Ready)')
    const blocked = build(`${text}\n@c = COMMENT "here" AT ${home.x / 16},${home.y / 16 - 1}`, rung)
    const box = boxOf(blocked, 'Ready')
    expect(box.position.y).toBe(home.y)
    expect(box.position.x).toBeLessThan(home.x - 144)
    expect(Math.abs(box.position.x % 16)).toBe(0)
  })

  it('lays an element whose position was removed, and a new one, out below the elements that have one', () => {
    const rung = build(CHAIN.join('\n'))
    const lowest = Math.max(...rung.nodes.map((each) => each.position.y + (each.height ?? 0)))
    const text = textOf(rung).replace(/(@o = .*) AT \S+$/m, '$1')
    const edited = build(`${text}\n@p = OUT Lamp := @t.Q`, rung)
    for (const id of ['o', 'p']) {
      expect(node(edited, id).position.y).toBeGreaterThan(lowest)
      expect(node(edited, id).position.y % 16).toBe(0)
    }
    for (const id of ['a', 't']) expect(node(edited, id)).toEqual(node(rung, id))
    expect(textOf(build(textOf(edited), edited))).toBe(textOf(edited))
  })

  it('places a new input box or continuation with no position beside the pin of a placed element', () => {
    const rung = build(CHAIN.join('\n'))
    const text = textOf(rung).replace(/PT := T#5s AT \S+\)/, 'PT := @n)')
    const edited = build(`${text}\n@n = CONTINUATION preset`, rung)
    const pin = node(edited, 't').position.y + 96
    expect(node(edited, 'n').position.y + 16).toBe(pin)
    expect(node(edited, 'n').position.x + 112).toBeLessThanOrEqual(node(edited, 't').position.x - 48)
  })

  it('refuses two elements that overlap, naming both with their positions', () => {
    const rung = build(CHAIN.join('\n'))
    const { x, y } = at(rung, 'a')
    const text = textOf(rung).replace(/(@o = .*) AT \S+$/m, `$1 AT ${x + 1},${y + 1}`)
    const message = failure(text, rung)
    expect(message).toMatch(
      /^line 3, column 1: @o at \d+,\d+ \(size 8 x 2\) overlaps @a at \d+,\d+ \(size [\d.]+ x [\d.]+\)/,
    )
    expect(failure(text)).toContain('overlaps')
    const box = textOf(rung).replace(/IN2 := Ready AT \S+\)/, `IN2 := Ready AT ${x},${y})`)
    expect(failure(box, rung)).toMatch(/line 1, column \d+: the input box Ready of @a at .* overlaps @a at /)
  })

  it('accepts two elements that touch', () => {
    const rung = build(CHAIN.join('\n'))
    const { x, y } = at(rung, 'o')
    expect(failure(`${textOf(rung)}\n@p = OUT Lamp := @t.Q AT ${x},${y + 2}`, rung)).toBe('')
  })

  it('keeps a diagram drawn with overlapping elements writable, and refuses only an overlap the text makes', () => {
    const clean = build(CHAIN.join('\n'))
    const { x, y } = at(clean, 'a')
    const drawn = movedBy(
      clean,
      'o',
      (x + 1) * 16 - node(clean, 'o').position.x,
      (y + 1) * 16 - node(clean, 'o').position.y,
    )
    const text = textOf(drawn)
    expect(text.startsWith('(* READONLY')).toBe(false)
    expect(failure(text, drawn)).toBe('')
    expect(failure(text.replace('T#5s', 'T#9s'), drawn)).toBe('')
    const elsewhere = text.replace(/(@t = .*) AT \S+$/m, '$1 AT 60,40')
    expect(failure(elsewhere, drawn)).toBe('')
    const nudged = text.replace(/(@o = .*) AT \S+$/m, `$1 AT ${x + 2},${y + 1}`)
    expect(failure(nudged, drawn)).toBe('')
    const onto = text.replace(/(@t = .*) AT \S+$/m, `$1 AT ${x},${y}`)
    expect(failure(onto, drawn)).toContain('@t at')
  })

  it('prints the position of an input box wired to several pins wherever it is named', () => {
    const rung = build('@a = AND(IN1 := X, IN2 := Y)\n@o = OUT Q1 := @a.OUT')
    const [first, second] = rung.edges.filter((edge) => edge.target === 'a')
    const shared: FBDRungState = {
      ...rung,
      nodes: rung.nodes.filter((each) => each.id !== second.source),
      edges: rung.edges.map((edge) => (edge === second ? { ...edge, source: first.source } : edge)),
    }
    const text = textOf(shared)
    const place = /IN1 := X (AT -?\d+,-?\d+),/.exec(text)?.[1] ?? ''
    expect(text).toContain(`@a = AND(IN1 := X ${place}, IN2 := X ${place}) AT`)
    const sorted = (state: FBDRungState) => JSON.stringify([...state.nodes].sort((a, b) => a.id.localeCompare(b.id)))
    expect(sorted(build(text, shared))).toBe(sorted(shared))
    const fresh = build(text)
    expect(fresh.nodes.filter((each) => each.type === 'input-variable')).toHaveLength(1)
    expect(textOf(fresh)).toBe(text)
    const moved = build(text.replaceAll(`X ${place}`, 'X AT -20,-9'), shared)
    expect(moved.nodes.filter((each) => each.type === 'input-variable')).toHaveLength(1)
    expect(boxOf(moved, 'X').position).toEqual({ x: -320, y: -144 })
    expect(failure(text.replace(`IN2 := X ${place}`, 'IN2 := X AT 0,30'), shared)).toContain(
      `X is the input box also named on line 1 ${place}: give it the same position wherever it is named`,
    )
  })

  describe('an input box named on several lines', () => {
    const sorted = (state: FBDRungState) => JSON.stringify([...state.nodes].sort((a, b) => a.id.localeCompare(b.id)))
    const boxesOf = (rung: FBDRungState) => rung.nodes.filter((each) => each.type === 'input-variable')
    const wiresFrom = (rung: FBDRungState, name: string) =>
      rung.edges.filter((edge) => edge.source === boxOf(rung, name).id)
    /** `rung` with the boxes of `others` deleted and their wires starting at the box of `name`. */
    const fannedOut = (rung: FBDRungState, name: string, others: readonly string[]): FBDRungState => {
      const into = boxOf(rung, name).id
      const gone = new Set(others.map((other) => boxOf(rung, other).id))
      return {
        ...rung,
        nodes: rung.nodes.filter((each) => !gone.has(each.id)),
        edges: rung.edges.map((edge) => (gone.has(edge.source) ? { ...edge, source: into } : edge)),
      }
    }
    const FAN = '@b1 = AND(IN1 := X, IN2 := Y)\n@o1 = OUT A := Z\n@k1 = CONNECTOR c := W\n@n1 = CONTINUATION c'

    it('reads a box shared by a block pin, an OUT and a CONNECTOR as one box, with and without the diagram', () => {
      const shared = fannedOut(build(FAN), 'X', ['Z', 'W'])
      const text = textOf(shared)
      expect(text.startsWith('(* READONLY')).toBe(false)
      const place = /IN1 := X (AT -?\d+,-?\d+),/.exec(text)?.[1] ?? ''
      expect(text).toMatch(new RegExp(`@o1 = OUT A := X ${place} AT -?\\d+,-?\\d+`))
      expect(text).toMatch(new RegExp(`@k1 = CONNECTOR c := X ${place} AT -?\\d+,-?\\d+`))
      const fresh = build(text)
      expect(boxesOf(fresh)).toHaveLength(2)
      expect(wiresFrom(fresh, 'X')).toHaveLength(3)
      expect(textOf(fresh)).toBe(text)
      expect(fresh.nodes).toHaveLength(shared.nodes.length)
      expect(sorted(build(text, shared))).toBe(sorted(shared))
      expect(textOf(build(text, shared))).toBe(text)
    })

    it('writes the printed text of a fan-out into a POU that has no diagram yet', () => {
      const text = '@b1 = AND(IN1 := X AT 0,2, IN2 := Y AT 0,5) AT 11,0\n@o1 = OUT A := X AT 0,2 AT 11,14'
      expect(failure(text)).toBe('')
      const rung = build(text)
      expect(boxesOf(rung)).toHaveLength(2)
      expect(wiresFrom(rung, 'X')).toHaveLength(2)
      expect(boxOf(rung, 'X').position).toEqual({ x: 0, y: 32 })
      expect(textOf(rung)).toBe(text)
    })

    it('keeps the shared box when a line that names it is renamed', () => {
      const shared = fannedOut(build(`${FAN}\n@o2 = OUT B := V`), 'X', ['Z', 'W', 'V'])
      const text = textOf(shared)
      const renamed = build(text.replace('@o2 =', '@o3 ='), shared)
      expect(boxesOf(renamed)).toHaveLength(2)
      expect(boxOf(renamed, 'X')).toEqual(boxOf(shared, 'X'))
      expect(wiresFrom(renamed, 'X')).toHaveLength(4)
      expect(renamed.edges.some((edge) => edge.target === 'o3' && edge.source === boxOf(shared, 'X').id)).toBe(true)
    })

    it('refuses another variable placed on the shared box, and says how to have it placed', () => {
      const shared = fannedOut(build(FAN), 'X', ['Z', 'W'])
      const text = textOf(shared)
      const place = /IN1 := X AT (-?\d+,-?\d+),/.exec(text)?.[1] ?? ''
      const message = failure(text.replace('A := X', 'A := X2'), shared)
      expect(message).toContain(`the input box X2 of @o1 at ${place} (size 8 x 2) overlaps the input box X of @b1`)
      expect(message).toContain('fed by a variable or literal takes both ATs or neither, so on @o1 and @k1 remove both')
      expect(failure(text.replace(/A := X AT \S+ AT \S+/, 'A := X2'), shared)).toBe('')
      expect(failure(text.replace(/A := X AT \S+/, 'A := X2 AT -30,40'), shared)).toBe('')
    })

    it('draws two boxes for the same variable at two positions', () => {
      const outs = build('@o1 = OUT A := X AT 0,0 AT 11,0\n@o2 = OUT B := X AT 0,4 AT 11,4')
      expect(boxesOf(outs)).toHaveLength(2)
      const pins = build('@b1 = AND(IN1 := X AT 0,2, IN2 := X AT 0,5) AT 11,0')
      expect(boxesOf(pins)).toHaveLength(2)
      expect(textOf(pins)).toBe('@b1 = AND(IN1 := X AT 0,2, IN2 := X AT 0,5) AT 11,0')
    })
  })
})

describe('comments in the text form', () => {
  const SECTIONS = [
    '@c1 = COMMENT "1. Field inputs"',
    '@t = T0:TON(IN := Start, PT := T#5s)',
    '@o1 = OUT Lamp := @t.Q',
    '@c2 = COMMENT "2. Line sequencing: the conveyor runs while the line is ready and no fault is latched"',
    '@a = AND(IN1 := Ready, IN2 := Run)',
    '@o2 = OUT Conveyor := @a.OUT',
    '@c3 = COMMENT "3. Alarms"',
    '@r = R0:SR(S1 := Fault, R := Reset)',
    '@o3 = OUT Alarm := @r.Q1',
  ]
  const node = (rung: FBDRungState, id: string) => {
    const found = rung.nodes.find((candidate) => candidate.id === id)
    if (!found) throw new Error(`no node ${id}`)
    return found
  }
  const rect = (each: FBDRungState['nodes'][number]) => ({
    left: each.position.x,
    top: each.position.y,
    right: each.position.x + (each.width ?? 0),
    bottom: each.position.y + (each.height ?? 0),
  })
  const overlaps = (rung: FBDRungState): string[] =>
    rung.nodes.flatMap((first, index) =>
      rung.nodes.slice(index + 1).flatMap((second) => {
        const [a, b] = [rect(first), rect(second)]
        return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
          ? [`${first.id} overlaps ${second.id}`]
          : []
      }),
    )
  /** The nodes drawn for one line: its element and the input boxes wired into it. */
  const rowOf = (rung: FBDRungState, id: string) => [
    node(rung, id),
    ...rung.edges.filter((edge) => edge.target === id).map((edge) => node(rung, edge.source)),
  ]
  const notesOf = (text: string, live?: FBDRungState): string[] => {
    const result = buildFbdFromText(parseFbd(text), context, live)
    if (!result.ok) throw result.error
    return result.notes
  }

  it('puts the comment of each section right above the top-left of its section, with nothing overlapping', () => {
    const rung = build(SECTIONS.join('\n'))
    expect(overlaps(rung)).toEqual([])
    const heads = [
      ['c1', 't'],
      ['c2', 'a'],
      ['c3', 'r'],
    ]
    for (const [comment, head] of heads) {
      const row = rowOf(rung, head).map(rect)
      const box = rect(node(rung, comment))
      expect(box.left).toBe(Math.min(...row.map((each) => each.left)))
      expect(box.bottom).toBe(Math.min(...row.map((each) => each.top)) - 16)
      expect(box.left % 16).toBe(0)
      expect(box.top % 16).toBe(0)
    }
    expect(rect(node(rung, 'c1')).top).toBe(0)
    expect(rect(node(rung, 'c2')).top).toBeGreaterThan(rect(node(rung, 'o1')).bottom)
    expect(rect(node(rung, 'c3')).top).toBeGreaterThan(rect(node(rung, 'o2')).bottom)
    expect(notesOf(SECTIONS.join('\n'))).toEqual([])
  })

  it('runs the logic in the same order with and without the comments', () => {
    const logic = SECTIONS.filter((line) => !line.includes('COMMENT'))
    expect(st(build(SECTIONS.join('\n')))).toBe(st(build(logic.join('\n'))))
  })

  it('prints each comment before the line it heads, and builds the printed text into the same diagram', () => {
    const rung = build(SECTIONS.join('\n'))
    const text = textOf(rung)
    expect(bare(text).split('\n')).toEqual(SECTIONS)
    const again = build(text)
    const places = (state: FBDRungState) =>
      state.nodes.map((each) => `${each.type ?? ''} ${each.position.x},${each.position.y}`).sort()
    expect(places(again)).toEqual(places(rung))
    expect(textOf(again)).toBe(text)
    const sorted = (state: FBDRungState) => JSON.stringify([...state.nodes].sort((a, b) => a.id.localeCompare(b.id)))
    expect(sorted(build(text, rung))).toBe(sorted(rung))
  })

  it('prints a comment by where it is: before the nearest line at or below its top, or last', () => {
    const rung = build(SECTIONS.join('\n'))
    const lowest = Math.max(...rung.nodes.map((each) => rect(each).bottom))
    const moved: FBDRungState = {
      ...rung,
      nodes: rung.nodes.map((each) =>
        each.id === 'c1'
          ? { ...each, position: { x: 0, y: lowest + 160 } }
          : each.id === 'c3'
            ? { ...each, position: { x: node(rung, 'o2').position.x, y: node(rung, 'o2').position.y - 64 } }
            : each,
      ),
    }
    expect(idsOf(textOf(moved))).toEqual(['t', 'o1', 'c2', 'a', 'c3', 'o2', 'r', 'o3', 'c1'])
  })

  it('stacks two comments in a row above the same line, and keeps a comment with no line after it last', () => {
    const text = ['@c1 = COMMENT "one"', '@c2 = COMMENT "two"', '@o = OUT Lamp := Start', '@c3 = COMMENT "end"']
    const rung = build(text.join('\n'))
    expect(overlaps(rung)).toEqual([])
    const [one, two, end, out] = ['c1', 'c2', 'c3', 'o'].map((id) => rect(node(rung, id)))
    expect(one.left).toBe(two.left)
    expect(two.top).toBe(one.bottom + 16)
    expect(Math.min(...rowOf(rung, 'o').map((each) => rect(each).top))).toBe(two.bottom + 16)
    expect(end.top).toBeGreaterThan(out.bottom)
    expect(end.left).toBe(0)
    expect(bareTextOf(rung).split('\n')).toEqual(text)
  })

  it('sizes a new comment by its text: one line up to 24 units wide, then wrapped, on the grid', () => {
    const rung = build(SECTIONS.join('\n'))
    expect([node(rung, 'c1').width, node(rung, 'c1').height]).toEqual([160, 48])
    expect([node(rung, 'c2').width, node(rung, 'c2').height]).toEqual([384, 48])
    expect(node(rung, 'c2').measured).toEqual({ width: 384, height: 48 })
    const short = node(build('@c = COMMENT "ok"'), 'c')
    expect([short.width, short.height]).toEqual([144, 48])
    const long = node(build(`@c = COMMENT "${'several words here '.repeat(12).trim()}"`), 'c')
    expect([long.width, long.height]).toEqual([384, 96])
    const lines = node(build('@c = COMMENT "one\\ntwo\\nthree\\nfour"'), 'c')
    expect([lines.width, lines.height]).toEqual([144, 80])
  })

  it('keeps the size and the place of a live comment whose text changes', () => {
    const rung = build(SECTIONS.join('\n'))
    const resized: FBDRungState = {
      ...rung,
      nodes: rung.nodes.map((each) => (each.id === 'c1' ? { ...each, width: 320, height: 96 } : each)),
    }
    const edited = build(textOf(resized).replace('1. Field inputs', 'Inputs from the field, debounced'), resized)
    expect(node(edited, 'c1')).toMatchObject({ width: 320, height: 96, position: node(rung, 'c1').position })
  })

  it('puts a comment added to a positioned diagram above the element of its next line', () => {
    const logic = SECTIONS.filter((line) => !line.includes('COMMENT'))
    const rung = build(logic.join('\n'))
    const lines = textOf(rung).split('\n')
    const at = lines.findIndex((line) => line.startsWith('@a = '))
    const text = [...lines.slice(0, at), '@note = COMMENT "Sequencing"', ...lines.slice(at)].join('\n')
    const edited = build(text, rung)
    expect(notesOf(text, rung)).toEqual([])
    expect(overlaps(edited)).toEqual([])
    const [comment, head] = [rect(node(edited, 'note')), rect(node(edited, 'a'))]
    expect(comment.left).toBe(head.left)
    expect(comment.bottom).toBe(head.top - 16)
    for (const each of rung.nodes) expect(node(edited, each.id).position).toEqual(each.position)
    expect(textOf(edited).split('\n')[at]).toMatch(/^@note = COMMENT "Sequencing" AT /)
  })

  it('looks up and to the left for a free place when the one above the element is taken', () => {
    const rung = build('@a = AND(IN1 := Ready, IN2 := Run)\n@o = OUT Lamp := @a.OUT')
    const head = rect(node(rung, 'a'))
    const blocked = build(`${textOf(rung)}\n@wall = COMMENT "wall" AT ${head.left / 16},${head.top / 16 - 4}`, rung)
    const text = `@note = COMMENT "Sequencing"\n${textOf(blocked)}`
    const edited = build(text, blocked)
    expect(notesOf(text, blocked)).toEqual([])
    expect(overlaps(edited)).toEqual([])
    const comment = rect(node(edited, 'note'))
    expect(comment.bottom).toBeLessThanOrEqual(head.top - 16)
    expect(comment.left).toBeLessThanOrEqual(head.left)
    expect(head.top - comment.bottom + head.left - comment.left).toBeLessThanOrEqual(36 * 16)
  })

  it('falls back to the bottom, with a note, when no place near the element is free', () => {
    const rung = build('@a = AND(IN1 := Ready, IN2 := Run)\n@o = OUT Lamp := @a.OUT')
    const head = rect(node(rung, 'a'))
    const wall: FBDRungState = {
      ...rung,
      nodes: [
        ...rung.nodes,
        {
          id: 'wall',
          type: 'comment',
          position: { x: head.left - 60 * 16, y: head.top - 40 * 16 },
          width: 100 * 16,
          height: 40 * 16 - 16,
          data: { content: 'wall' },
        },
      ],
    }
    const text = textOf(wall).replace('@a = ', '@note = COMMENT "Sequencing"\n@a = ')
    const edited = build(text, wall)
    expect(overlaps(edited)).toEqual([])
    const lowest = Math.max(...wall.nodes.map((each) => rect(each).bottom))
    expect(rect(node(edited, 'note')).top).toBeGreaterThan(lowest)
    expect(notesOf(text, wall)).toEqual([
      expect.stringMatching(
        /^@note: no free place above @a, so the comment is at 0,\d+, below the diagram; place it with openplc pou move <pou> @note --above @id$/,
      ),
    ])
  })
})

describe('node ids of a diagram written as text', () => {
  const FIRST = ['@i1 = IN Start', '@b1 = AND(IN1 := @i1, IN2 := Stop)', '@o1 = OUT Motor := @b1.OUT'].join('\n')
  const unique = (rung: FBDRungState): boolean => new Set(rung.nodes.map((node) => node.id)).size === rung.nodes.length

  it.each(['@i1 = IN Other', '@i1 = OUT Lamp := @b1.OUT', '@I1 = IN Other'])(
    'gives %j a node of its own when a live input box that prints inside a pin has that id',
    (added) => {
      const live = build(FIRST)
      const text = textOf(live)
      expect(text).not.toContain('@i1')
      expect(text).toMatch(/IN1 := Start AT -?\d+,-?\d+/)
      const edited = build(`${text}\n${added}`, live)
      expect(unique(edited)).toBe(true)
      const reread = textOf(edited)
      expect(reread.startsWith('(* READONLY')).toBe(false)
      expect(bare(reread)).toContain(added)
      expect(bare(reread)).toContain('@b1 = AND(IN1 := Start, IN2 := Stop)')
      expect(reread).toContain(/IN1 := Start AT -?\d+,-?\d+/.exec(text)?.[0])
      expect(textOf(build(reread, edited))).toBe(reread)
    },
  )

  it('takes the box written again under its first id as the same wire into the pin', () => {
    const live = build(FIRST)
    const edited = build(FIRST, live)
    expect(unique(edited)).toBe(true)
    expect(bareTextOf(edited)).toBe(bareTextOf(live))
  })

  it('refuses a text whose element would share its id with a node the diagram keeps', () => {
    const drawn = build(['@b = AND(IN1 := P, IN2 := Q)', '@a1 = OUT X := @b.OUT', '@zz = OUT Y := @b.OUT'].join('\n'))
    const live: FBDRungState = {
      ...drawn,
      nodes: drawn.nodes.map((node) => (node.id === 'zz' ? { ...node, id: 'A1' } : node)),
      edges: drawn.edges.map((edge) => (edge.target === 'zz' ? { ...edge, target: 'A1' } : edge)),
    }
    const text = textOf(live)
    expect(text.startsWith('(* READONLY')).toBe(false)
    expect(idsOf(text)).not.toContain('a1')
    const result = buildFbdFromText(parseFbd(`${text}\n@a1 = IN Fresh`), context, live)
    expect(result.ok ? '' : result.error.message).toBe(
      `line ${text.split('\n').length + 1}, column 1: two elements of the diagram would have the id a1: give @a1 another id`,
    )
  })
})

describe('overlaps a text write makes without moving an element', () => {
  const failure = (text: string, live: FBDRungState): string => {
    const result = buildFbdFromText(parseFbd(text), context, live)
    return result.ok ? '' : result.error.message
  }
  const live = (below: string): FBDRungState => {
    const block = build('@b1 = AND(IN1 := A, IN2 := B) AT 20,5')
    const found = block.nodes.find((node) => node.id === 'b1')
    const bottom = Math.ceil(((found?.position.y ?? 0) + (found?.height ?? 0)) / 16)
    return build(`@b1 = AND(IN1 := A, IN2 := B) AT 20,5\n${below} AT 20,${bottom}`)
  }

  it.each([
    ['@c1 = COMMENT "below"', 'IN2 := B AT', 'IN2 := B, EN := Run AT'],
    ['@c1 = COMMENT "below"', 'IN2 := B AT', 'IN2 := B, IN3 := C, IN4 := D AT'],
    ['@c1 = OUT Lamp := @b1.OUT', 'IN2 := B AT', 'IN2 := B, EN := Run AT'],
  ])('refuses a block that grows over %j where it stands', (below, from, to) => {
    const rung = live(below)
    const text = textOf(rung)
    expect(failure(text, rung)).toBe('')
    const grown = text.replace(new RegExp(`${from} (\\S+)\\)`), `${to.replace(/ AT$/, '')})`)
    expect(grown).not.toBe(text)
    expect(failure(grown, rung)).toMatch(
      /^line \d+, column 1: @b1 at 20,5 \(size [\d.]+ x [\d.]+\) overlaps @c1 at 20,\d+ /,
    )
  })
})

describe('the run order of elements a text write moves', () => {
  const notes = (text: string, live?: FBDRungState): string[] => {
    const result = buildFbdFromText(parseFbd(text), context, live)
    if (!result.ok) throw result.error
    return result.notes
  }
  const THREE = ['@o1 = OUT A := X', '@o2 = OUT B := Y', '@o3 = OUT C := Z']

  it('says so when elements with no ORDER the diagram already had run in another order', () => {
    const live = build(THREE.join('\n'))
    const text = textOf(live)
    expect(notes(THREE.join('\n'))).toEqual([])
    expect(notes(text, live)).toEqual([])
    const lines = text.split('\n')
    const rewritten = [THREE[0], ...lines.slice(1)].join('\n')
    expect(st(build(rewritten, live))).toMatch(/B := Y;[^]*C := Z;[^]*A := X;/)
    expect(notes(rewritten, live)).toEqual([
      'elements with no ORDER run by position, and they now run in another order: @o2, @o3, @o1 (check with openplc pou st <pou>)',
    ])
  })

  it('says nothing for a new element, a deleted one, or an order the text sets with ORDER', () => {
    const live = build(THREE.join('\n'))
    const lines = textOf(live).split('\n')
    expect(notes([...lines, '@o4 = OUT D := W'].join('\n'), live)).toEqual([])
    expect(notes(lines.slice(1).join('\n'), live)).toEqual([])
    expect(
      notes(
        lines.map((line, index) => (index === 2 ? line.replace(/ AT (\S+)$/, ' ORDER 1 AT $1') : line)).join('\n'),
        live,
      ),
    ).toEqual([])
  })
})

describe('positions the text form refuses as ambiguous', () => {
  const failure = (text: string): string => {
    try {
      parseFbd(text)
      return ''
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }

  it.each([
    ['@o1 = OUT M1 := A AT 0,0', 19, "'@o1 = OUT M1 := A AT bx,by AT ex,ey'", "'@o1 = OUT M1 := A'"],
    ['@o1 = INOUT M1 := 5 AT 0,0', 21, "'@o1 = INOUT M1 := 5 AT bx,by AT ex,ey'", "'@o1 = INOUT M1 := 5'"],
    ['@k1 = CONNECTOR c := A AT 0,0', 24, "'@k1 = CONNECTOR c := A AT bx,by AT ex,ey'", "'@k1 = CONNECTOR c := A'"],
    [
      '@o1 = OUT M1 := @b.OUT | A AT 0,0',
      28,
      "'@o1 = OUT M1 := @b.OUT | A AT bx,by AT ex,ey'",
      "'@o1 = OUT M1 := @b.OUT | A'",
    ],
    [
      '@o1 = OUT M1 := A ORDER 2 AT 0,0',
      27,
      "'@o1 = OUT M1 := A AT bx,by ORDER 2 AT ex,ey'",
      "'@o1 = OUT M1 := A ORDER 2'",
    ],
  ])('refuses the one AT of %j, and says the two ways to write it', (text, column, both, neither) => {
    const message = failure(text)
    expect(message).toContain(
      `line 1, column ${column}: this AT could be the position of the element or of its input box`,
    )
    expect(message).toContain(`write both, the input box first, as in ${both}`)
    expect(message).toContain(`or neither, as in ${neither}`)
  })

  it.each([
    '@o1 = OUT M1 := A AT 0,0 AT 11,0',
    '@o1 = OUT M1 := A',
    '@o1 = OUT M1 := A AT 0,0 ORDER 2 AT 11,0',
    '@o1 = INOUT M1 := A AT 0,0 AT 11,0',
    '@k1 = CONNECTOR c := A AT 0,0 AT 11,0',
    '@o1 = OUT M1 := @b.OUT AT 11,0',
    '@o1 = OUT M1 := A | @b.OUT AT 11,0',
    '@o1 = OUT M1 AT 11,0',
    '@k1 = CONNECTOR c AT 11,0',
  ])('reads %j', (text) => {
    expect(failure(text)).toBe('')
    expect(printFbd(parseFbd(text))).toBe(text)
  })

  it('prints both positions on every box and connector line of a diagram, a box wired to two pins included', () => {
    const rung = build(['@a = AND(IN1 := X, IN2 := Y)', '@o = OUT Q1 := Z', '@k = CONNECTOR c := 1'].join('\n'))
    const x = rung.nodes.find((node) => JSON.stringify(node.data.variable).includes('"X"'))
    const z = rung.nodes.find((node) => JSON.stringify(node.data.variable).includes('"Z"'))
    const fanned: FBDRungState = {
      ...rung,
      nodes: rung.nodes.filter((node) => node !== z),
      edges: rung.edges.map((edge) => (edge.source === z?.id ? { ...edge, source: x?.id ?? '' } : edge)),
    }
    for (const each of [rung, fanned]) {
      const text = textOf(each)
      expect(text.startsWith('(* READONLY')).toBe(false)
      for (const line of text.split('\n').filter((one) => / = (OUT|CONNECTOR) /.test(one))) {
        expect(line).toMatch(/ := \w+ AT -?\d+,-?\d+ AT -?\d+,-?\d+$/)
      }
      expect(textOf(build(text, each))).toBe(text)
    }
  })

  it.each([
    [
      '@o = OUT y := x AT 3,4 ORDER 2',
      17,
      "'@o = OUT y := x AT bx,by ORDER 2 AT ex,ey', or neither, as in '@o = OUT y := x ORDER 2'",
    ],
    ['@o = OUT y := @b.OUT AT 3,4 ORDER 2', 22, "write '@o = OUT y := @b.OUT ORDER 2 AT 3,4'"],
    ['@o = OUT y AT 3,4 ORDER 2', 12, "write '@o = OUT y ORDER 2 AT 3,4'"],
    ['@b = AND(IN1 := a, IN2 := c) AT 3,4 ORDER 2', 30, "write '@b = AND(IN1 := a, IN2 := c) ORDER 2 AT 3,4'"],
    ['@i = IN x AT 3,4 ORDER 2', 11, "write '@i = IN x ORDER 2 AT 3,4'"],
  ])('refuses the AT before ORDER of %j', (text, column, shape) => {
    const message = failure(text)
    expect(message).toContain(`line 1, column ${column}: AT comes after ORDER: `)
    expect(message).toContain(shape)
  })

  it.each([
    '@i = IN x AT 1.5,2',
    '@i = IN x AT 4',
    '@o = OUT y AT 1.5,2',
    '@o = OUT y := x AT 1.5,2',
    '@o = OUT y := @b.OUT AT 1.5,2',
    '@n = CONTINUATION c AT 1.5,2',
  ])('reports the position help for the malformed position of %j', (text) => {
    expect(failure(text)).toContain('a position is written AT x,y, in whole grid units')
  })
})
