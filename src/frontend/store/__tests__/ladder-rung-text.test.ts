import { emitLdBody } from '@root/backend/shared/transpilers/st-transpiler/walker/ld'
import type { PLCVariable } from '@root/middleware/shared/ports/types'
import { EMPTY_LABEL_SOURCE } from '@root/middleware/shared/utils/ladder-layout/labels'
import { readRungStructure } from '@root/middleware/shared/utils/ladder-layout/structure'

import { buildRungFromText, buildWrittenRung, rungToText, type RungTextContext } from '../slices/ladder/utils/rung-text'
import type { RungLadderState } from '../slices/ladder/types'
import { createTestStore } from '../testing'
import { LadderTextError, MAX_NESTING, parseRungs, printRung, type RungText } from '../../utils/ladder-text/syntax'
import { createBlockSignatureResolver } from '../../utils/PLC/xml-parser/block-signatures'

const boolVariable = (name: string): PLCVariable => ({
  name,
  class: 'local',
  type: { definition: 'base-type', value: 'bool' },
  location: '',
  documentation: '',
  debug: false,
})
const instance = (name: string, type: string): PLCVariable => ({
  ...boolVariable(name),
  type: { definition: 'derived', value: type },
})

const BOOLS = Array.from({ length: 12 }, (_, index) => `b${index}`)
const INSTANCES = ['T0:TON', 'T1:TOF', 'C0:CTU', 'C1:CTUD', 'S0:SR', 'R0:RS', 'P0:TP'].map((entry) => entry.split(':'))
const context: RungTextContext = {
  variables: [...BOOLS.map(boolVariable), ...INSTANCES.map(([name, type]) => instance(name, type))],
  resolveBlock: createBlockSignatureResolver([], createTestStore().getState().libraries.system, undefined),
  labelSource: EMPTY_LABEL_SOURCE,
}

/** A small deterministic generator, so a failing case can be replayed from its seed. */
function random(seed: number): (below: number) => number {
  let state = seed >>> 0 || 1
  return (below) => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) % below
  }
}

interface RandomRungOptions {
  /** Puts a block inside the contact network of an input pin, which no diagram can hold. */
  blockInInputNetwork?: boolean
}

/** Writes a random rung text: contacts, parallels and blocks with networks on their BOOL pins, ending in coils. */
function randomRung(seed: number, options: RandomRungOptions = {}): string {
  const next = random(seed)
  const pick = <T>(items: readonly T[]): T => items[next(items.length)]
  const contact = (): string => `${pick(['', '', '!', '/', '\\'])}${pick(BOOLS)}`
  const contacts = (depth: number): string => {
    const length = 1 + next(3)
    return Array.from({ length }, () =>
      depth < 2 && next(4) === 0 ? `(${contacts(depth + 1)} | ${contacts(depth + 1)})` : contact(),
    ).join(' & ')
  }
  const coil = (): string => `-> ${pick(['', '', '!', '+', '-', '/', '\\'])}${pick(BOOLS)}`
  const coils = (): string => (next(3) === 0 ? `(${coil()} | ${coil()})` : coil())
  const network = (): string => `{${contacts(1)}}`
  const inner = (): string => pick(['T0:TON(PT := T#3s)', 'P0:TP(PT := T#1s)', `R0:RS(R1 := ${network()})`])
  /** A network on an output pin: it may hold blocks, and ends in coils. */
  const outputNetwork = (): string => {
    const items = [...(next(2) ? [contacts(1)] : []), ...(next(2) ? [inner()] : [])]
    const end = coils()
    return `{${[...items, ...(end.startsWith('(') ? [end] : [])].join(' & ')}${end.startsWith('(') ? '' : `${items.length > 0 ? ' ' : ''}${end}`}}`
  }
  const block = (): string => {
    if (options.blockInInputNetwork) return `C1:CTUD(CD := {${contacts(1)} & ${inner()}}, PV := 7)`
    switch (next(9)) {
      case 0:
        return `T0:TON(PT := T#${1 + next(9)}s)`
      case 1:
        return `T1:TOF(PT := T#${1 + next(9)}s, ET => ${pick(BOOLS)})`
      case 2:
        return `C0:CTU(R := ${next(2) ? network() : pick(BOOLS)}, PV := ${next(50)})`
      case 3:
        return `C1:CTUD(CD := ${network()}, R := ${network()}, LD := ${next(2) ? network() : 'b0'}, PV := 7${
          next(2) ? `, QD => {${coils()}}` : ''
        })`
      case 6:
        return `C1:CTUD(CD := ${network()}, PV := ${next(9)}, QD => ${outputNetwork()})`
      case 7:
        return `C1:CTUD(EN, CU := ${network()}, CD := ${next(2) ? network() : pick(BOOLS)}, R := ${network()}, PV := ${next(9)}, QU => ${outputNetwork()}${
          next(2) ? `, QD => ${outputNetwork()}` : ''
        })`
      case 4:
        return `S0:SR(R := ${network()})`
      case 5:
        return `R0:RS(R1 := ${network()})`
      default:
        return `AND(IN2 := ${network()})`
    }
  }
  const items: string[] = []
  const length = 1 + next(4)
  for (let index = 0; index < length; index++) {
    const kind = options.blockInInputNetwork && index === 0 ? 0 : next(5)
    if (kind === 0) items.push(block())
    else if (kind === 1 && index > 0) items.push(`(${contacts(1)} & ${block()} | ${contacts(1)})`)
    else items.push(contacts(0))
  }
  const end = coils()
  return `RUNG r${seed}\n  ${items.join(' & ')}${end.startsWith('(') ? ' & ' : ' '}${end};`
}

const toRf = (rung: RungLadderState) => ({
  id: rung.id,
  comment: rung.comment,
  reactFlowViewport: rung.reactFlowViewport,
  nodes: rung.nodes.map((node) => ({ id: node.id, type: node.type ?? '', position: node.position, data: node.data })),
  edges: rung.edges.map(({ id, source, target, sourceHandle, targetHandle }) => ({
    id,
    source,
    target,
    sourceHandle,
    targetHandle,
  })),
})

/** The rung's ST with its temporaries numbered in order: their names come from random node ids. */
const st = (rung: RungLadderState): string => {
  const names = new Map<string, string>()
  return emitLdBody({ rungs: [toRf(rung)] }).bodySt.replace(/_TMP_([A-Za-z_]+?)\d{3,}/g, (name, kind: string) => {
    const known = names.get(name) ?? `_TMP_${kind}#${names.size + 1}`
    names.set(name, known)
    return known
  })
}

function only(text: string): Extract<RungText, { kind: 'rung' }> {
  const [rung] = parseRungs(text)
  if (rung?.kind !== 'rung') throw new Error(`expected one editable rung in ${text}`)
  return rung
}

/** Builds a rung as a write does: built, read back and compared with what was written. */
function build(text: string): RungLadderState {
  const result = buildWrittenRung(only(text), context)
  if (!result.ok) throw result.error
  return result.rung
}

/** The first node of `type` with its variable renamed, as a diagram drawn in the editor can have it. */
function renamed(rung: RungLadderState, type: string, name: string): RungLadderState {
  const target = rung.nodes.find((node) => node.type === type)
  return {
    ...rung,
    nodes: rung.nodes.map((node) => (node === target ? { ...node, data: { ...node.data, variable: { name } } } : node)),
  }
}

const errorOf = (run: () => unknown): LadderTextError => {
  try {
    run()
  } catch (error) {
    if (error instanceof LadderTextError) return error
    throw error
  }
  throw new Error('expected a LadderTextError')
}

describe('Ladder text form', () => {
  it('prints a CTU with a network of contacts on R and reads it back from the diagram', () => {
    const text = 'RUNG r1 "count parts"\n  Start & C0:CTU(R := {(b1 & !b2 | b3)}, PV := 10, CV => b4) -> b5;'
    const rung = build(text)
    const structure = readRungStructure(rung)
    expect(structure.railHandles.size).toBe(1)
    expect(rung.handleBranches?.map(({ handleId, direction }) => [handleId, direction])).toEqual([['R', 'input']])
    expect(rung.nodes.filter((node) => node.data.branchContext !== undefined).length).toBe(5)
    const back = rungToText(rung, context, () => 'unexpected')
    expect(printRung(back)).toBe(text)
    expect(st(rung)).toMatch(/C0\(CU := Start, R := .*b1.*b2.*|C0\(CU := Start, R := .*b3/)
    expect(st(rung)).toMatch(/R := [^,]*b1/)
    expect(st(rung)).toMatch(/R := [^,]*NOT\(?b2/)
  })

  it('keeps networks on several BOOL inputs and an output of one block', () => {
    const text =
      'RUNG r2\n  b0 & C1:CTUD(CD := {b1 & (b2 | b3)}, R := {b4}, LD := {(b5 | b6 & b7)}, PV := 7, QD => {(-> b8 | -> +b9)}) -> b10;'
    const rung = build(text)
    expect(printRung(rungToText(rung, context, () => 'unexpected'))).toBe(text)
    const branches = (rung.handleBranches ?? []).map(({ handleId, direction }) => `${handleId}:${direction}`).sort()
    expect(branches).toEqual(['CD:input', 'LD:input', 'QD:output', 'R:input'])
    expect(st(rung)).toMatch(/b8 := C1\.QD/)
  })

  it('round-trips 1000 random rungs: diagram to text to diagram gives the same text and the same ST', () => {
    let blocksInOutputNetworks = 0
    for (let seed = 1; seed <= 1000; seed++) {
      const text = printRung(only(randomRung(seed)))
      if (/=> \{[^}]*:(TON|TP|RS)\(/.test(text)) blocksInOutputNetworks++
      const rung = build(text)
      const back = rungToText(rung, context, () => 'READONLY')
      if (back.kind !== 'rung') throw new Error(`seed ${seed} came back read-only:\n${text}`)
      if (printRung(back) !== text) throw new Error(`seed ${seed} reads back differently:\n${text}\n${printRung(back)}`)
      if (st(build(printRung(back))) !== st(rung)) throw new Error(`seed ${seed} emits different ST:\n${text}`)
    }
    expect(blocksInOutputNetworks).toBeGreaterThan(20)
  }, 60000)

  it('grows a MUX, whose inputs start at IN0, to the highest input written', () => {
    const text = 'RUNG r5\n  b0 & MUX(EN, K := 3, IN0 := 25, IN1 := 12, IN2 := 7, IN3 := 13, IN4 := 42) -> b2;'
    expect(printRung(rungToText(build(text), context, () => ''))).toBe(text)
  })

  it('grows an extensible block to its highest input when an input in between is left empty', () => {
    const rung = build('RUNG r4\n  b0 & ADD(EN, IN1 := 1, IN3 := 3) -> b2;')
    expect(printRung(rungToText(rung, context, () => ''))).toBe('RUNG r4\n  b0 & ADD(EN, IN1 := 1, IN3 := 3) -> b2;')
  })

  it('normalizes pin order to the block, so text written in any order reads back the same', () => {
    const rung = build('RUNG r3\n  b0 & C0:CTU(PV := 3, R := {b1}) -> b2;')
    expect(printRung(rungToText(rung, context, () => ''))).toBe('RUNG r3\n  b0 & C0:CTU(R := {b1}, PV := 3) -> b2;')
  })

  it('marks a rung read-only, with its ST, when a pin network does not start at the rail', () => {
    const rung = build('RUNG r4\n  b0 & C0:CTU(R := {b1}, PV := 3) -> b2;')
    const railEdge = rung.edges.find((edge) => edge.sourceHandle?.startsWith('branch_'))
    if (!railEdge) throw new Error('no rail edge')
    const cut: RungLadderState = { ...rung, edges: rung.edges.filter((edge) => edge !== railEdge) }
    const text = rungToText(cut, context, () => 'C0(CU := b0, PV := 3);')
    expect(text.kind).toBe('readonly')
    expect(printRung(text)).toContain('C0(CU := b0, PV := 3);')
    expect(printRung(parseRungs(printRung(text))[0])).toBe(printRung(text))
  })

  it.each([
    ['RUNG r\n  b0 & -> ;', 2, 11, 'a coil needs a variable'],
    ['RUNG r\n  b0 & () -> b2;', 2, 8, 'empty parentheses'],
    ['RUNG r\n  b0 & (b1 | ) -> b2;', 2, 14, 'a parallel branch is empty'],
    ['RUNG r\n  b0 & (b1 || b3) -> b2;', 2, 13, 'a parallel branch is empty'],
    ['RUNG r\n  b0 & (b1 & b3 -> b2;', 2, 22, "expected ')'"],
    ['RUNG r\n  b0 & !(b1 & b3) -> b2;', 2, 8, '! applies to one contact, not to a group'],
    ['RUNG r\n  b0 & !(!b1) -> b2;', 2, 8, '! applies to one contact, not to a group'],
    ['RUNG r\n  b0 -> b1', 2, 11, "expected ';'"],
    ['RUNG r\n  b0 & C0:CTU(R := {b1, PV := 3) -> b2;', 2, 23, "expected '}'"],
    ['RUNG r\n  b0 & C0:CTU(R := b1 -> b2;', 2, 23, 'expected , or )'],
    ['RUNG r "open\n  b0 -> b1;', 1, 8, 'string is not closed'],
    ['RUNG\n  b0 -> b1;', 2, 3, 'identifier'],
    ['RUNG r\n  b0 & C0:CTU(R := {}, PV := 3) -> b2;', 2, 21, 'expected an element'],
    ['RUNG r READONLY (* never closed', 1, 17, 'comment is not closed'],
    ['RUNG r\n  b0 | b1 -> b2;', 2, 6, 'parallel branches go in parentheses: (A | B)'],
    ['RUNG r\n  b0 AND b1 -> b2;', 2, 6, 'use & | ! instead of AND OR NOT'],
    ['RUNG r\n  (b0 or b1) -> b2;', 2, 7, 'use & | ! instead of AND OR NOT'],
    ['RUNG r\n  NOT b0 -> b2;', 2, 3, 'use & | ! instead of AND OR NOT'],
    ['RUNG r\n  b0 & NOT b1 -> b2;', 2, 8, 'use & | ! instead of AND OR NOT'],
    ['RUNG r\n  b0 & NOT(b1) -> b2;', 2, 8, 'use & | ! instead of AND OR NOT'],
    ['RUNG r\n  b0 & AND(b1, b3) -> b2;', 2, 8, 'use & | ! instead of AND OR NOT'],
    ['RUNG r\n  b0 // start\n  -> b2;', 2, 6, 'comments are not allowed inside a rung'],
    ['RUNG r\n  // start\n  b0 -> b2;', 2, 3, 'comments are not allowed inside a rung'],
    ['RUNG r\n  b0 (* start *) -> b2;', 2, 6, 'comments are not allowed inside a rung'],
    ['RUNG r (* start *)\n  b0 -> b2;', 1, 8, 'comments are not allowed inside a rung'],
    ['RUNG r\n  b0 & C0:CTU(PV := 3 // limit\n) -> b2;', 2, 23, 'comments are not allowed inside a rung'],
    ['RUNG r\n  b0 & !(b1 | b3) -> b2;', 2, 8, '! applies to one contact, not to a group'],
    ['RUNG r\n  b0 & /(b1 & b3) -> b2;', 2, 8, '/ applies to one contact, not to a group'],
    [
      'RUNG r\n  b0 -> (b1 | b2);',
      2,
      9,
      'write several coils as `& (-> X | -> Y)` in parallel or `-> X -> Y` in a row',
    ],
    ['RUNG -\n  b0 -> b1;', 1, 6, 'a rung needs an identifier'],
    ['RUNG -a\n  b0 -> b1;', 1, 6, 'a rung needs an identifier'],
    ['RUNG a-\n  b0 -> b1;', 2, 3, 'invalid rung identifier'],
    ['RUNG a--b\n  b0 -> b1;', 1, 8, 'invalid rung identifier'],
    ['RUNG a - b\n  b0 -> b1;', 1, 8, 'expected an element'],
    ['RUNG r\n  b0 & C0:CTU(R := !b1, PV := 3) -> b2;', 2, 20, "pin R takes a variable or a literal, not '!b1'"],
    [
      'RUNG r\n  b0 & C0:CTU(R := b1 | b3, PV := 3) -> b2;',
      2,
      20,
      'wrap a contact network in { }, as in R := {b1 | b3}',
    ],
    ['RUNG r\n  b0 & C0:CTU(R := (b1 | b3), PV := 3) -> b2;', 2, 20, 'wrap a contact network in { }'],
    ['RUNG r\n  b0 & C0:CTU(R := b1 & b3) -> b2;', 2, 20, 'wrap a contact network in { }'],
    ['RUNG r\n  b0 & C0:CTU(PV := b1 + 1) -> b2;', 2, 24, 'expected , or )'],
    ['RUNG r\n  b0 & C0:CTU(PV := LEN(b1)) -> b2;', 2, 21, 'takes a variable or a literal'],
    ['RUNG r\n  b0 & C0:CTU(CV => !b1) -> b2;', 2, 21, 'takes a variable or a literal'],
    [
      'RUNG r\n  b0 & C1:CTUD(CD := {b1 & T0:TON(PT := T#1s)}, PV := 1) -> b2;',
      2,
      28,
      'blocks are not allowed inside an input-pin network: TON is in the network of pin CD',
    ],
    [
      'RUNG r\n  b0 & C1:CTUD(CD := {(b1 | b3 & AND(IN2 := b4))}, PV := 1) -> b2;',
      2,
      34,
      'blocks are not allowed inside an input-pin network',
    ],
  ])('refuses %j at line %i, column %i', (text, line, column, reason) => {
    const error = errorOf(() => parseRungs(text))
    expect(error.at).toEqual({ line, column })
    expect(error.reason).toContain(reason)
  })

  it.each([
    ['RUNG r\n  b0 & NOPE(IN := b1) -> b2;', 'block type NOPE'],
    ['RUNG r\n  b0 & CTU(PV := 3) -> b2;', 'function block'],
    ['RUNG r\n  b0 & X:AND(IN2 := b1) -> b2;', 'takes no instance'],
    ['RUNG r\n  b0 & C0:CTU(CU := b1) -> b2;', 'cannot be bound'],
    ['RUNG r\n  b0 & C0:CTU(Q2 := b1) -> b2;', 'no input pin Q2'],
    ['RUNG r\n  b0 & C0:CTU(R := b1, R := {b3}) -> b2;', 'bound twice'],
    ['RUNG r\n  b0 & C0:CTU(CV => 5) -> b2;', 'needs a variable'],
    ['RUNG r\n  b0 & C0:CTU(PV := {b1}) -> b2;', 'pin PV of CTU is INT, not BOOL: only a BOOL pin takes a network'],
    ['RUNG r\n  b0 & C0:CTU(CV => {-> b1}) -> b2;', 'pin CV of CTU is INT, not BOOL'],
    ['RUNG r\n  b0 & ADD(EN, IN1 := {b1}, IN2 := 1) -> b2;', 'pin IN1 of ADD is ANY_NUM, not BOOL'],
    ['RUNG r\n  b0 & T0:CTU(PV := 3) -> b2;', 'T0 is declared as TON, not CTU'],
    ['RUNG r\n  b0 & b1:TON(PT := T#1s) -> b2;', 'b1 is declared as bool, not TON'],
  ])('refuses the block in %j with its position', (text, reason) => {
    const result = buildRungFromText(only(text), context)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.reason).toContain(reason)
    expect(result.error.at.line).toBe(2)
  })

  it.each([
    "b0 & EQ(EN, IN1 := 'a,b) $' c', IN2 := \"wide\") -> b2;",
    'b0 & EQ(EN, IN1 := STRING#\'x y\', IN2 := WSTRING#"z") -> b2;',
    'b0 & T0:TON(PT := T#2s) & T1:TOF(PT := TIME#1h30m_5.5s) -> b2;',
    'b0 & C0:CTU(PV := INT#5) & C1:CTUD(PV := -12) -> b2;',
    'b0 & ADD(EN, IN1 := 16#FF, IN2 := INT#16#1F, IN3 := 2#1010_0101, IN4 := +7) -> b2;',
    'b0 & ADD(EN, IN1 := 1.5, IN2 := -2.5e3, IN3 := REAL#1.0E-3, IN4 := 1_000) -> b2;',
    'b0 & EQ(EN, IN1 := %IW0, IN2 := %QX0.1) & NE(EN, IN1 := %MD12, IN2 := TRUE) -> b2;',
    'b0 & EQ(EN, IN1 := table[3], IN2 := grid[i, j + 1].cell) -> b2;',
    'b0 & EQ(EN, IN1 := machine.axis[2].speed, IN2 := list[index[1]]) -> b2;',
    'b0 & EQ(EN, IN1 := D#2024-01-31, IN2 := DT#2024-01-31-12:30:00) -> b2;',
    'b0 & C0:CTU(R := b1, PV := 3, CV => store.count) -> b2;',
    'b0 & C0:CTU(R := {b1 & !b3 | /b4}, PV := 3) -> b2;',
  ])('takes the pin values of %j and reads them back as written', (body) => {
    const text = printRung(only(`RUNG r\n  ${body}`))
    expect(printRung(rungToText(build(text), context, () => 'unexpected'))).toBe(text)
  })

  it.each([
    ['((b0 & b1) | (b3 & b4)) -> b2;', '(b0 & b1 | b3 & b4) -> b2;'],
    ['((b0 & b1) | b3) -> b2;', '(b0 & b1 | b3) -> b2;'],
    ['(b0 & (b1 | b3)) -> b2;', 'b0 & (b1 | b3) -> b2;'],
    ['((b0)) -> b2;', 'b0 -> b2;'],
    ['(b0) & (b1) -> b2;', 'b0 & b1 -> b2;'],
    ['b0 & (b1 & b3) & b4 -> b2;', 'b0 & b1 & b3 & b4 -> b2;'],
    ['(((b0 & b1)) | ((b3 & (b4 | b5)))) -> b2;', '(b0 & b1 | b3 & (b4 | b5)) -> b2;'],
    ['(b0 | ((b1 & !b3) | (b4 & /b5))) & b6 -> b2;', '(b0 | b1 & !b3 | b4 & /b5) & b6 -> b2;'],
    ['(b0 | (b1)) -> b2;', '(b0 | b1) -> b2;'],
    ['b0 & !(b1) & /((b3)) -> b2;', 'b0 & !b1 & /b3 -> b2;'],
    ['(b0 & b1) -> b2 -> b3;', 'b0 & b1 -> b2 -> b3;'],
    ['b0 & ((-> b1 | -> b2));', 'b0 & (-> b1 | -> b2);'],
    ['b0 & C0:CTU(R := {((b1 & b3) | b4)}, PV := 3) -> b2;', 'b0 & C0:CTU(R := {(b1 & b3 | b4)}, PV := 3) -> b2;'],
  ])('reads %j as %j: redundant parentheses build the same diagram', (grouped, plain) => {
    const text = `RUNG r\n  ${grouped}`
    const expected = `RUNG r\n  ${plain}`
    expect(printRung(only(text))).toBe(expected)
    const rung = build(text)
    expect(printRung(rungToText(rung, context, () => 'unexpected'))).toBe(expected)
    expect(st(rung)).toBe(st(build(expected)))
    expect(toRf(rung).edges.length).toBe(toRf(build(expected)).edges.length)
  })

  it('binds & tighter than | inside nested parentheses', () => {
    const parallel = only('RUNG r\n  (b0 & (b1 | b3) | b4) -> b2;').body.items[0]
    if (parallel.kind !== 'parallel') throw new Error('expected a parallel group')
    expect(parallel.branches.map((branch) => branch.items.map((item) => item.kind))).toEqual([
      ['contact', 'parallel'],
      ['contact'],
    ])
    expect(st(build('RUNG r\n  ((b0 & b1) | (b3 & b4)) -> b2;')).trim()).toBe('b2 := b1 AND b0 OR b4 AND b3;')
  })

  it('writes several coils in a row or in parallel, the two forms the coil hint names', () => {
    for (const body of ['b0 -> b1 -> b2;', 'b0 & (-> b1 | -> b2);']) {
      const text = `RUNG r\n  ${body}`
      expect(printRung(rungToText(build(text), context, () => 'unexpected'))).toBe(text)
    }
  })

  it('reads a rung identifier with - between its parts, as the editor names rungs', () => {
    const [rung] = parseRungs('RUNG rung_Main_635be45f-5602-4177-b30c-ef155242af49\n  b0 -> b1;')
    expect(rung.id).toBe('rung_Main_635be45f-5602-4177-b30c-ef155242af49')
  })

  it('accepts on a write the same rung in another letter case and pin order', () => {
    const result = buildWrittenRung(only('RUNG r\n  B0 & c0:ctu(pv := 3, r := {B1}) -> b2;'), context)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(printRung(rungToText(result.rung, context, () => 'unexpected'))).toBe(
      'RUNG r\n  b0 & C0:CTU(R := {b1}, PV := 3) -> b2;',
    )
  })

  it('refuses on a write a rung whose diagram reads back as other text, at the rung', () => {
    const swapped: RungTextContext = {
      ...context,
      resolveBlock: (type) => context.resolveBlock(type.toUpperCase() === 'TON' ? 'TOF' : type),
    }
    const rung = only(
      'RUNG first\n  b0 -> b1;\nRUNG second\n  b0 & X9:TON(PT := T#1s) -> b2;'.split('RUNG first\n  b0 -> b1;\n')[1],
    )
    expect(buildRungFromText(rung, swapped).ok).toBe(true)
    const result = buildWrittenRung(rung, swapped)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.at).toEqual({ line: 1, column: 1 })
    expect(result.error.reason).toBe(
      'rung second cannot be drawn as written: it reads back as: b0 & X9:TOF(PT := T#1s) -> b2;',
    )
  })

  it.each([
    ['a contact named with a space', 'contact', 'Start Button', '`Start Button` & C0:CTU'],
    ['a contact named with a dash', 'contact', 'a-b', '`a-b` & C0:CTU'],
    ['a contact with no name yet', 'contact', '', '`` & C0:CTU'],
    ['a contact named as a keyword', 'contact', 'READONLY', '`READONLY` & C0:CTU'],
    ['a contact named with a back-tick and a backslash', 'contact', 'a`b\\c', '`a\\`b\\\\c` & C0:CTU'],
    ['a coil named as an expression', 'coil', 'b1 OR b2', '-> `b1 OR b2`;'],
    ['a coil with no name yet', 'coil', '', '-> ``;'],
    ['a block with no instance name', 'block', '', '& ``:CTU('],
    ['a block whose instance name has a space', 'block', 'my counter', '& `my counter`:CTU('],
    ['a pin bound to an expression', 'variable', 'NOT(man_mode)', 'CTU(R := `NOT(man_mode)`, PV := 3)'],
    ['a pin bound to an operator expression', 'variable', 'b1 OR b3', 'CTU(R := `b1 OR b3`, PV := 3)'],
  ])('reads %s as text between back-ticks, and builds the same diagram from it', (_, type, name, expected) => {
    const rung = renamed(build('RUNG r\n  b0 & C0:CTU(R := b1, PV := 3) -> b2;'), type, name)
    const text = rungToText(rung, context, () => 'unexpected')
    expect(text.kind).toBe('rung')
    const printed = printRung(text)
    expect(printed).toContain(expected)
    expect(printRung(parseRungs(printed)[0])).toBe(printed)
    const rebuilt = build(printed)
    expect(printRung(rungToText(rebuilt, context, () => 'unexpected'))).toBe(printed)
    expect(st(rebuilt)).toBe(st(rung))
  })

  it('prints names and values the grammar reads without back-ticks exactly as before', () => {
    const text = 'RUNG r\n  b0 & grid[1].cell & %IX0.1 & EQ(EN, IN1 := table[3], IN2 := T#2s) -> lamp.on;'
    expect(printRung(only(text))).toBe(text)
    expect(text).not.toContain('`')
  })

  it('refuses back-ticked text that is not closed, and an empty one as a pin value', () => {
    expect(errorOf(() => parseRungs('RUNG r\n  `b0 -> b1;')).reason).toContain('back-ticked text is not closed')
    expect(errorOf(() => parseRungs('RUNG r\n  b0 & C0:CTU(R := ``) -> b1;')).reason).toContain('a pin needs a value')
  })

  it('reads a literal in the box of an output pin as text, and refuses to write one', () => {
    const rung = build('RUNG r\n  b0 & C0:CTU(CV => b4) -> b2;')
    const literal: RungLadderState = {
      ...rung,
      nodes: rung.nodes.map((node) =>
        node.type === 'variable' && JSON.stringify(node.data.variable).includes('"b4"')
          ? { ...node, data: { ...node.data, variable: { name: '5' } } }
          : node,
      ),
    }
    expect(printRung(rungToText(literal, context, () => 'unexpected'))).toBe('RUNG r\n  b0 & C0:CTU(CV => 5) -> b2;')
    expect(buildWrittenRung(only('RUNG r\n  b0 & C0:CTU(CV => 5) -> b2;'), context).ok).toBe(false)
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
    const having = (pins: string[]): RungTextContext => ({
      ...context,
      resolveBlock: (type) => (type.toUpperCase() === 'MIXER' ? custom(pins) : context.resolveBlock(type)),
    })
    const text = 'RUNG r\n  b0 & M0:Mixer(SLOW := b1, FAST := b3) -> b2;'
    const drawn = (): RungLadderState => {
      const built = buildWrittenRung(only(text), having(['RUN', 'SLOW', 'FAST']))
      if (!built.ok) throw built.error
      return built.rung
    }

    it('reads a block of a deleted POU as text, by the pins it is drawn with', () => {
      const rung = drawn()
      expect(printRung(rungToText(rung, context, () => 'unexpected'))).toBe(text)
      const edited = only(text.replace('b0 &', 'b0 & b5 &'))
      expect(buildWrittenRung(edited, context).ok).toBe(false)
      const rewritten = buildWrittenRung(edited, context, rung)
      if (!rewritten.ok) throw rewritten.error
      expect(st(rewritten.rung)).toBe(st(rung).replace('b0', 'b5 AND b0'))
    })

    it('reads a block drawn with a pin its POU has since lost as text, and names the pin when it is rewritten', () => {
      const rung = drawn()
      const now = having(['RUN', 'SLOW'])
      expect(printRung(rungToText(rung, now, () => 'unexpected'))).toBe(text)
      const rewritten = buildWrittenRung(only(text.replace('b0 &', 'b0 & b5 &')), now, rung)
      expect(rewritten.ok).toBe(false)
      if (rewritten.ok) return
      expect(rewritten.error.reason).toContain('Mixer has no input pin FAST')
    })
  })

  it('reads a block dropped with no type chosen, which the editor names ???, and builds it again', () => {
    const rung = build('RUNG r\n  b0 & AND(IN2 := b1) -> b2;')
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
    const placeholder = buildRungFromText(only('RUNG r\n  b0 & `???`() -> b2;'), {
      ...context,
      resolveBlock: () => variant,
    })
    if (!placeholder.ok) throw placeholder.error
    const text = rungToText(placeholder.rung, context, () => 'unexpected')
    expect(printRung(text)).toBe('RUNG r\n  b0 & `???`() -> b2;')
    const rewritten = buildWrittenRung(only('RUNG r\n  b0 & b1 & `???`() -> b2;'), context, placeholder.rung)
    expect(rewritten.ok).toBe(true)
    expect(printRung(rungToText(rung, context, () => 'unexpected'))).toBe('RUNG r\n  b0 & AND(IN2 := b1) -> b2;')
  })

  it.each(['contact', 'coil'])('marks a rung read-only when a %s has a variant the text form does not know', (type) => {
    const rung = build('RUNG r\n  b0 -> b2;')
    const odd: RungLadderState = {
      ...rung,
      nodes: rung.nodes.map((node) =>
        node.type === type ? { ...node, data: { ...node.data, variant: 'odd' } } : node,
      ),
    }
    expect(rungToText(odd, context, () => 'b2 := b0;')).toMatchObject({
      kind: 'readonly',
      reason: `a ${type} has the unknown variant odd`,
    })
  })

  it('says why a rung is read-only, and still reads one printed without a reason', () => {
    const rung = build('RUNG r4\n  b0 & C0:CTU(R := {b1}, PV := 3) -> b2;')
    const railEdge = rung.edges.find((edge) => edge.sourceHandle?.startsWith('branch_'))
    const cut: RungLadderState = { ...rung, edges: rung.edges.filter((edge) => edge !== railEdge) }
    const printed = printRung(rungToText(cut, context, () => 'C0(CU := b0, PV := 3);'))
    expect(printed.split('\n').slice(0, 3)).toEqual([
      'RUNG r4 READONLY',
      '  (* READONLY: a contact (b1) is not wired in series between the power rails *)',
      '  (* Structured Text equivalent:',
    ])
    expect(parseRungs(printed)[0]).toMatchObject({
      kind: 'readonly',
      reason: 'a contact (b1) is not wired in series between the power rails',
      st: 'C0(CU := b0, PV := 3);',
    })
    const old = 'RUNG r4 READONLY "note"\n  (* Structured Text equivalent:\n    C0(CU := b0);\n  *);'
    expect(parseRungs(old)[0]).toMatchObject({ kind: 'readonly', comment: 'note', reason: '', st: 'C0(CU := b0);' })
    expect(printRung(parseRungs(old)[0])).toBe(old)
  })

  it('still reads as text a diagram whose instance is declared with another type, and refuses to write it', () => {
    const undeclared: RungTextContext = {
      ...context,
      variables: context.variables.filter((variable) => variable.name !== 'T0'),
    }
    const text = 'RUNG r\n  b0 & T0:CTU(PV := 3) -> b2;'
    const built = buildWrittenRung(only(text), undeclared)
    if (!built.ok) throw built.error
    expect(printRung(rungToText(built.rung, context, () => 'unexpected'))).toBe(text)
    expect(buildWrittenRung(only(text), context).ok).toBe(false)
  })

  it('refuses 200 random rungs that put a block inside an input-pin network', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const text = randomRung(seed, { blockInInputNetwork: true })
      const error = errorOf(() => parseRungs(text))
      if (!error.reason.includes('blocks are not allowed inside an input-pin network')) {
        throw new Error(`seed ${seed} was refused for another reason: ${error.message}\n${text}`)
      }
    }
  })

  it('refuses branches nested 10,000 deep without exhausting the stack', () => {
    const deep = `RUNG r\n  ${'('.repeat(10000)}b0 | b1${')'.repeat(10000)} -> b2;`
    expect(errorOf(() => parseRungs(deep)).reason).toContain(`deeper than ${MAX_NESTING}`)
    const pins = `RUNG r\n  ${'C0:CTU(R := {'.repeat(10000)}b0${'})'.repeat(10000)} -> b2;`
    expect(errorOf(() => parseRungs(pins)).reason).toContain(`deeper than ${MAX_NESTING}`)
  })
})
