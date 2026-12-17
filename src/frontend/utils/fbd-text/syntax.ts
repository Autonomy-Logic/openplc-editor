/**
 * FBD text form: one line per element, each input pin naming its source, no layout.
 *
 *   @b1 = T0:TON(IN := Start, PT := T#5s)
 *   @b2 = ADD(IN1 := @b1.ET, IN2 := 10, EN := Run)
 *   @o1 = OUT Motor := @b1.Q ORDER 2
 *   @k1 = CONNECTOR done := @b1.Q
 *   @n1 = CONTINUATION done
 *   @c1 = COMMENT "free text"
 *
 * A source is `@id.PIN` (a block output), `@id` (an element with one output) or a variable or literal, which becomes an
 * input variable box. `IN expr` declares an input variable box of its own; `INOUT expr := source` an in-out box. A bare
 * `EN` in a block's pin list turns on execution control. `ORDER n` sets the execution order. Lines run in the order the
 * compiler runs them; new elements run after the existing ones unless given an order.
 */

import { isLiteral, isPinValue, isVariableReference } from '../ladder-text/syntax'

export interface Position {
  line: number
  column: number
}

export type FbdSource =
  | { kind: 'element'; id: string; pin?: string; at: Position }
  | { kind: 'expr'; text: string; at: Position }

export interface FbdPin {
  pin: string
  source: FbdSource
  at: Position
}

export type FbdElement =
  | {
      kind: 'block'
      id: string
      type: string
      instance: string | undefined
      executionControl: boolean
      pins: FbdPin[]
      order: number
      at: Position
    }
  | { kind: 'out' | 'inout'; id: string; expr: string; source: FbdSource | undefined; order: number; at: Position }
  | { kind: 'in'; id: string; expr: string; order: number; at: Position }
  | { kind: 'connector'; id: string; name: string; source: FbdSource | undefined; at: Position }
  | { kind: 'continuation'; id: string; name: string; at: Position }
  | { kind: 'comment'; id: string; text: string; at: Position }

export type FbdText = { kind: 'diagram'; elements: FbdElement[] } | { kind: 'readonly'; reason: string; st: string }

export class FbdTextError extends Error {
  constructor(
    readonly at: Position,
    readonly reason: string,
  ) {
    super(`line ${at.line}, column ${at.column}: ${reason}`)
  }
}

const ID = /^[A-Za-z_][A-Za-z0-9_]*/
const ORDER_SUFFIX = /\s+ORDER\s+(\d+)\s*$/
const READONLY_HEAD = '(* READONLY: '
const ST_HEAD = '(* Structured Text equivalent:'

export const isFbdId = (text: string): boolean => /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(text)

/* ───────────────────────────── printing ───────────────────────────── */

const printSource = (source: FbdSource): string =>
  source.kind === 'expr' ? source.text : `@${source.id}${source.pin !== undefined ? `.${source.pin}` : ''}`

const withOrder = (text: string, order: number): string => (order > 0 ? `${text} ORDER ${order}` : text)

export function printElement(element: FbdElement): string {
  const head = `@${element.id} = `
  switch (element.kind) {
    case 'block': {
      const pins = element.pins.map((pin) => `${pin.pin} := ${printSource(pin.source)}`)
      if (element.executionControl && !element.pins.some((pin) => pin.pin === 'EN')) pins.push('EN')
      const callee = element.instance !== undefined ? `${element.instance}:${element.type}` : element.type
      return withOrder(`${head}${callee}(${pins.join(', ')})`, element.order)
    }
    case 'out':
    case 'inout': {
      const source = element.source ? ` := ${printSource(element.source)}` : ''
      return withOrder(`${head}${element.kind.toUpperCase()} ${element.expr}${source}`, element.order)
    }
    case 'in':
      return withOrder(`${head}IN ${element.expr}`, element.order)
    case 'connector':
      return `${head}CONNECTOR ${element.name}${element.source ? ` := ${printSource(element.source)}` : ''}`
    case 'continuation':
      return `${head}CONTINUATION ${element.name}`
    case 'comment':
      return `${head}COMMENT ${JSON.stringify(element.text)}`
  }
}

export function printFbd(text: FbdText): string {
  if (text.kind === 'readonly') {
    const st = text.st.replace(/\*\)/g, '* )')
    return `${READONLY_HEAD}${text.reason.replace(/\*\)/g, '* )')} *)\n${ST_HEAD}\n${st}\n*)`
  }
  return text.elements.map(printElement).join('\n')
}

/* ───────────────────────────── parsing ───────────────────────────── */

/** A cursor over one line; columns are 1-based. */
class Line {
  index = 0

  constructor(
    readonly text: string,
    readonly number: number,
  ) {}

  at(index = this.index): Position {
    return { line: this.number, column: index + 1 }
  }

  fail(reason: string, index = this.index): never {
    throw new FbdTextError(this.at(index), reason)
  }

  skipSpace(): void {
    while (this.index < this.text.length && /\s/.test(this.text[this.index])) this.index++
  }

  done(): boolean {
    this.skipSpace()
    return this.index >= this.text.length
  }

  peek(literal: string): boolean {
    this.skipSpace()
    return this.text.startsWith(literal, this.index)
  }

  expect(literal: string): void {
    if (!this.peek(literal)) this.fail(`expected '${literal}', found ${this.found()}`)
    this.index += literal.length
  }

  found(): string {
    this.skipSpace()
    if (this.index >= this.text.length) return 'end of line'
    return `'${this.text.slice(this.index, this.index + 12).split(/\s/)[0] || this.text[this.index]}'`
  }

  word(what: string): string {
    this.skipSpace()
    const match = ID.exec(this.text.slice(this.index))
    if (!match) this.fail(`expected ${what}, found ${this.found()}`)
    this.index += match[0].length
    return match[0]
  }

  /** A word followed by a space, without consuming it otherwise. */
  keyword(word: string): boolean {
    this.skipSpace()
    const rest = this.text.slice(this.index)
    if (!rest.startsWith(word) || !/^(\s|$)/.test(rest.slice(word.length))) return false
    this.index += word.length
    return true
  }

  /** The text up to one of `stops` outside quotes and brackets; the caller checks what it may be. */
  expr(stops: readonly string[], what: string): { text: string; at: Position } {
    this.skipSpace()
    const start = this.index
    let depth = 0
    let quote = ''
    for (; this.index < this.text.length; this.index++) {
      const char = this.text[this.index]
      if (quote) {
        if (char === '$') this.index++
        else if (char === quote) quote = ''
        continue
      }
      if (char === "'" || char === '"') quote = char
      else if (char === '[' || char === '(') depth++
      else if ((char === ']' || char === ')') && depth > 0) depth--
      else if (depth === 0 && stops.some((stop) => this.text.startsWith(stop, this.index))) break
    }
    if (quote) this.fail('a quoted literal is not closed', start)
    const text = this.text.slice(start, this.index).trim()
    if (text === '') this.fail(`expected ${what}, found ${this.found()}`, start)
    return { text, at: this.at(start) }
  }

  /** A variable box's content: a variable reference or a literal, nothing that has to be evaluated. */
  value(stops: readonly string[], what: string): { text: string; at: Position } {
    const value = this.expr(stops, what)
    if (!isPinValue(value.text)) {
      this.fail(
        `expected ${what}, found '${value.text}': an expression cannot go in a variable box`,
        value.at.column - 1,
      )
    }
    return value
  }

  /** The variable an OUT or INOUT box writes to. */
  target(kind: string): string {
    const { text, at } = this.expr([':='], 'a variable')
    if (isLiteral(text)) this.fail(`${kind} needs a variable to write to, not the literal ${text}`, at.column - 1)
    if (/\s/.test(text)) this.fail(`a variable cannot contain spaces: ${text}`, at.column - 1)
    if (!isVariableReference(text)) this.fail(`${kind} needs a variable to write to, not '${text}'`, at.column - 1)
    return text
  }

  source(stops: readonly string[]): FbdSource {
    this.skipSpace()
    const at = this.at()
    if (this.text[this.index] === '@') {
      this.index++
      const id = this.word('an element id after @')
      if (this.text[this.index] !== '.') return { kind: 'element', id, at }
      this.index++
      return { kind: 'element', id, pin: this.word('a pin name after .'), at }
    }
    const value = this.expr(stops, 'a source')
    if (!isPinValue(value.text)) {
      this.fail(`an FBD pin takes a variable, a literal or @element.PIN, not '${value.text}'`, value.at.column - 1)
    }
    return { kind: 'expr', ...value }
  }
}

function parseBlock(line: Line, id: string, first: string, order: number, at: Position): FbdElement {
  let type = first
  let instance: string | undefined
  if (line.peek(':')) {
    line.expect(':')
    instance = first
    type = line.word('a block type after the instance name')
  }
  line.expect('(')
  const pins: FbdPin[] = []
  let executionControl = false
  const seen = new Set<string>()
  if (!line.peek(')')) {
    for (;;) {
      line.skipSpace()
      const pinAt = line.at()
      const pin = line.word('a pin name')
      if (pin === 'EN' && (line.peek(',') || line.peek(')'))) {
        executionControl = true
      } else {
        line.expect(':=')
        const upper = pin.toUpperCase()
        if (seen.has(upper)) line.fail(`pin ${pin} is bound twice`, pinAt.column - 1)
        seen.add(upper)
        if (upper === 'EN') executionControl = true
        pins.push({ pin, source: line.source([',', ')']), at: pinAt })
      }
      if (line.peek(')')) break
      line.expect(',')
    }
  }
  line.expect(')')
  return { kind: 'block', id, type, instance, executionControl, pins, order, at }
}

function parseElement(line: Line): FbdElement {
  line.skipSpace()
  const at = line.at()
  line.expect('@')
  const id = line.word('an element id')
  if (!isFbdId(id)) line.fail(`element id ${id} is longer than 32 characters`, at.column)
  line.expect('=')

  const orderMatch = ORDER_SUFFIX.exec(line.text)
  const commentLine = /^\s*COMMENT\s/.test(line.text.slice(line.index))
  const order = orderMatch && !commentLine ? Number(orderMatch[1]) : 0
  const end = orderMatch && !commentLine ? orderMatch.index : line.text.length
  const body = new Line(line.text.slice(0, end), line.number)
  body.index = line.index

  let element: FbdElement
  const outKind = body.keyword('INOUT') ? 'inout' : body.keyword('OUT') ? 'out' : undefined
  if (outKind !== undefined) {
    const kind = outKind
    const text = body.target(kind.toUpperCase())
    const source = body.peek(':=') ? (body.expect(':='), body.source([])) : undefined
    element = { kind, id, expr: text, source, order, at }
  } else if (body.keyword('IN')) {
    element = { kind: 'in', id, expr: body.value([], 'a variable or literal').text, order, at }
  } else if (body.keyword('CONNECTOR')) {
    const name = body.word('a connector name')
    const source = body.peek(':=') ? (body.expect(':='), body.source([])) : undefined
    element = { kind: 'connector', id, name, source, at }
  } else if (body.keyword('CONTINUATION')) {
    element = { kind: 'continuation', id, name: body.word('a connector name'), at }
  } else if (body.keyword('COMMENT')) {
    body.skipSpace()
    const start = body.index
    const match = /^"(?:[^"\\]|\\.)*"/.exec(body.text.slice(start))
    if (!match) throw new FbdTextError(body.at(start), 'expected a "quoted" comment')
    body.index += match[0].length
    element = { kind: 'comment', id, text: commentText(match[0], body.at(start)), at }
  } else {
    body.skipSpace()
    const first = body.word('OUT, INOUT, IN, CONNECTOR, CONTINUATION, COMMENT or a block')
    element = parseBlock(body, id, first, order, at)
  }
  if (!body.done()) body.fail(`unexpected ${body.found()}`)
  if (order > 0 && (element.kind === 'connector' || element.kind === 'continuation' || element.kind === 'comment')) {
    line.fail(`${element.kind} takes no ORDER`, orderMatch?.index ?? 0)
  }
  return element
}

/** The text of a quoted comment, with JSON string escapes. */
function commentText(quoted: string, at: Position): string {
  try {
    const parsed: unknown = JSON.parse(quoted)
    if (typeof parsed === 'string') return parsed
  } catch {
    // reported below
  }
  throw new FbdTextError(at, 'invalid string escape')
}

/** Reads the FBD text form. Blank lines are ignored; a read-only export parses back to its reason and ST. */
export function parseFbd(text: string): FbdText {
  const trimmed = text.trim()
  if (trimmed.startsWith(READONLY_HEAD)) {
    const reasonEnd = trimmed.indexOf(' *)')
    const stStart = trimmed.indexOf(ST_HEAD)
    const st =
      stStart >= 0
        ? trimmed
            .slice(stStart + ST_HEAD.length)
            .replace(/\*\)\s*$/, '')
            .trim()
        : ''
    return { kind: 'readonly', reason: trimmed.slice(READONLY_HEAD.length, reasonEnd), st }
  }
  const elements: FbdElement[] = []
  const ids = new Map<string, number>()
  text.split('\n').forEach((raw, index) => {
    if (raw.trim() === '') return
    const line = new Line(raw.replace(/\r$/, ''), index + 1)
    const element = parseElement(line)
    const key = element.id.toLowerCase()
    const previous = ids.get(key)
    if (previous !== undefined)
      line.fail(`element @${element.id} is already defined on line ${previous}`, element.at.column - 1)
    ids.set(key, index + 1)
    elements.push(element)
  })
  return { kind: 'diagram', elements }
}
