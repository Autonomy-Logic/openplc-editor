import { emitLdBody } from '@root/backend/shared/transpilers/st-transpiler/walker/ld'
import type { PLCVariable } from '@root/middleware/shared/ports/types'
import { EMPTY_LABEL_SOURCE } from '@root/middleware/shared/utils/ladder-layout/labels'
import { readRungStructure } from '@root/middleware/shared/utils/ladder-layout/structure'

import { buildRungFromText, rungToText, type RungTextContext } from '../slices/ladder/utils/rung-text'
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

/** Writes a random rung text: contacts, parallels and blocks with networks on their BOOL pins, ending in coils. */
function randomRung(seed: number): string {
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
  const block = (): string => {
    switch (next(7)) {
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
    const kind = next(5)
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

function build(text: string): RungLadderState {
  const result = buildRungFromText(only(text), context)
  if (!result.ok) throw result.error
  return result.rung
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
    for (let seed = 1; seed <= 1000; seed++) {
      const text = printRung(only(randomRung(seed)))
      const rung = build(text)
      const back = rungToText(rung, context, () => 'READONLY')
      if (back.kind !== 'rung') throw new Error(`seed ${seed} came back read-only:\n${text}`)
      if (printRung(back) !== text) throw new Error(`seed ${seed} reads back differently:\n${text}\n${printRung(back)}`)
      if (st(build(printRung(back))) !== st(rung)) throw new Error(`seed ${seed} emits different ST:\n${text}`)
    }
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
    ['RUNG r\n  b0 & (b1) -> b2;', 2, 8, 'parallel branches'],
    ['RUNG r\n  b0 -> b1', 2, 11, "expected ';'"],
    ['RUNG r\n  b0 & C0:CTU(R := {b1, PV := 3) -> b2;', 2, 23, "expected '}'"],
    ['RUNG r\n  b0 & C0:CTU(R := b1 -> b2;', 2, 28, 'expected , or )'],
    ['RUNG r "open\n  b0 -> b1;', 1, 8, 'string is not closed'],
    ['RUNG\n  b0 -> b1;', 2, 3, 'identifier'],
    ['RUNG r\n  b0 & C0:CTU(R := {}, PV := 3) -> b2;', 2, 21, 'expected an element'],
    ['RUNG r READONLY (* never closed', 1, 17, 'comment is not closed'],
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
  ])('refuses the block in %j with its position', (text, reason) => {
    const result = buildRungFromText(only(text), context)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.reason).toContain(reason)
    expect(result.error.at.line).toBe(2)
  })

  it('refuses branches nested 10,000 deep without exhausting the stack', () => {
    const deep = `RUNG r\n  ${'('.repeat(10000)}b0 | b1${')'.repeat(10000)} -> b2;`
    expect(errorOf(() => parseRungs(deep)).reason).toContain(`deeper than ${MAX_NESTING}`)
    const pins = `RUNG r\n  ${'C0:CTU(R := {'.repeat(10000)}b0${'})'.repeat(10000)} -> b2;`
    expect(errorOf(() => parseRungs(pins)).reason).toContain(`deeper than ${MAX_NESTING}`)
  })
})
