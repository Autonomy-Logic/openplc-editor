import { emitFbdBody } from '@root/backend/shared/transpilers/st-transpiler/walker/fbd'
import type { FBDRungState, PLCVariable } from '@root/middleware/shared/ports/types'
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
    expect(text.split('\n')[0]).toBe('@n1 = CONTINUATION timer_done')
    expect(text).toContain('@o2 = OUT Done := @c0.Q ORDER 1')
    expect(text).toContain('@c0 = C0:CTU(CU := @t0.Q, R := Reset, PV := 10)')
    expect(text).toContain('@add = ADD(IN1 := @c0.CV, IN2 := 1, IN3 := Offset)')
    expect(textOf(build(text))).toBe(text)
    expect(st(build(text))).toBe(st(rung))
  })

  it('grows a MUX, whose inputs start at IN0, to the highest input written', () => {
    const text = ['@m = MUX(K := 3, IN0 := 25, IN1 := 12, IN2 := 7, IN3 := 13, IN4 := 42)', '@o = OUT Picked := @m.OUT']
    const rung = build(text.join('\n'))
    expect(textOf(rung)).toContain(text[0])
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
    expect(textOf(build(text))).toBe(text)
  })

  it('takes a literal or a variable in an IN box, and a field or an address as an OUT target', () => {
    const text = ['@i = IN T#5s', '@j = IN limits[2].high', '@o = OUT machine.lamp := Start', '@p = OUT %QX0.1 := Stop']
    expect(
      textOf(build(text.join('\n')))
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
    expect(printFbd(fbdToText(lenient.rung, declared, () => 'unexpected'))).toContain(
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
    expect(printed).toContain(expected)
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
      expect(printed.split('\n')).toEqual(expect.arrayContaining([connector, continuation]))
      expect(textOf(build(printed, rung))).toBe(printed)
      expect(st(build(printed))).toBe(st(rung))
    },
  )

  it('prints values and names the grammar reads without back-ticks exactly as before', () => {
    expect(textOf(build(DRAWN))).not.toContain('`')
    expect(textOf(build(MIXED))).not.toContain('`')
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
    expect(textOf(drawn.rung)).toBe(text)
    const rewritten = buildFbdFromText(parseFbd(text.replace('Start', 'Stop')), context, drawn.rung)
    if (!rewritten.ok) throw rewritten.error
    expect(textOf(rewritten.rung)).toBe(text.replace('Start', 'Stop'))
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
      expect(printFbd(fbdToText(rung, context, () => 'unexpected'))).toBe(text)
      expect(buildFbdFromText(parseFbd(edited), context, undefined).ok).toBe(false)
      const rewritten = buildFbdFromText(parseFbd(edited), context, rung)
      if (!rewritten.ok) throw rewritten.error
      expect(st(rewritten.rung)).toBe(st(rung).replace('High', 'Fastest'))
    })

    it('reads a block drawn with a pin its POU has since lost as text, and names the pin when it is rewritten', () => {
      const rung = drawn()
      const now = having(['RUN', 'SLOW'])
      expect(printFbd(fbdToText(rung, now, () => 'unexpected'))).toBe(text)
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
      const text = textOf(drawn())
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
      expect(after.filter((line) => !before.includes(line))).toEqual(['@alarm = OUT Alarm := Run'])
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
      expect(textOf(rung)).toBe(text)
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
      expect(textOf(rung)).toBe(text)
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
      expect(textOf(swapped)).toContain('@o = OUT Lamp := @c.Q | @t.Q')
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
      expect(text).toBe('@a = AND(IN1 := X | Y, IN2 := Y)\n@o = OUT Q1 := @a.OUT')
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
      expect(text).toContain('@s = SEL(G := Fast | @n | Fast)')
      expect(st(build(text))).toBe(st(retyped))
      expect(sorted(build(text, retyped))).toBe(sorted(retyped))
      expect(build(text, retyped).edges).toEqual(retyped.edges)
    })

    it('keeps the boxes and wires of the sources an edit leaves on a pin', () => {
      const rung = build('@a = T0:TON(IN := X | Y | @n, PT := T#1s)\n@n = CONTINUATION go')
      const sourceOf = (state: FBDRungState, name: string) =>
        state.nodes.find((node) => JSON.stringify(node.data.variable).includes(`"${name}"`))
      const edited = build(textOf(rung).replace('X | Y | @n', 'Y | Z | X'), rung)
      expect(textOf(edited)).toContain('IN := Y | Z | X')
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

    for (let seed = 1; seed <= 300; seed++) {
      it(`seed ${seed} reads back to stable text and the same ST`, () => {
        const original = build(diagram(seed))
        const text = textOf(original)
        if (text.startsWith('(* READONLY')) throw new Error(`seed ${seed} is read-only:\n${text}\n${diagram(seed)}`)
        const rebuilt = build(text)
        if (textOf(rebuilt) !== text)
          throw new Error(`seed ${seed} reads back differently:\n${text}\n${textOf(rebuilt)}`)
        if (anyOrder(st(rebuilt)) !== anyOrder(st(original)))
          throw new Error(`seed ${seed} emits different ST:\n${text}`)
        const kept = build(text, original)
        const sorted = (rung: FBDRungState) => JSON.stringify([...rung.nodes].sort((a, b) => a.id.localeCompare(b.id)))
        if (sorted(kept) !== sorted(original)) {
          throw new Error(`seed ${seed}: unchanged text moved or changed nodes`)
        }
      })
    }

    for (let seed = 1; seed <= 300; seed++) {
      it(`seed ${seed} drawn with editor ids: a deleted line leaves every other element its id and place`, () => {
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
        if (reread !== remaining.join('\n')) {
          throw new Error(
            `seed ${seed}: after deleting ${deleted} the text reads\n${reread}\ninstead of\n${remaining.join('\n')}`,
          )
        }
        if (sorted(build(reread, edited)) !== sorted(edited)) {
          throw new Error(`seed ${seed}: re-applying the re-read text moved or changed nodes`)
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
    expect(textOf(rung)).toBe(text)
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
