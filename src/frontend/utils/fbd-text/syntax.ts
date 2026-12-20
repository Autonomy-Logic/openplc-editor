/**
 * FBD text form: one line per element, each input pin naming its source, with an optional position.
 *
 *   @b1 = T0:TON(IN := Start AT 4,3, PT := T#5s AT 4,6) AT 15,1
 *   @b2 = ADD(IN1 := @b1.ET, IN2 := 10, EN := Run)
 *   @o1 = OUT Motor := @b1.Q ORDER 2 AT 24,3
 *   @k1 = CONNECTOR done := @b1.Q
 *   @n1 = CONTINUATION done
 *   @c1 = COMMENT "free text" AT 0,20
 *
 * A source is `@id.PIN` (a block output), `@id` (an element with one output) or a variable or literal, which becomes an
 * input variable box; several wires into one pin, box or connector are its sources joined by `|`, in wire order.
 * `IN expr` declares an input variable box of its own; `INOUT expr := source` an in-out box. A bare `EN` in a
 * block's pin list turns on execution control. `ORDER n` sets the execution order. Lines run in the order the
 * compiler runs them; new elements run after the existing ones unless given an order. Text that is not a variable, a
 * literal or a name, such as an expression typed in a box or a name left empty, goes between back-ticks, verbatim.
 *
 * `AT x,y` is the top-left corner of an element in whole grid units (one unit is 16 px; negative values are legal).
 * It comes last on the line, after `ORDER n`; the last `AT` of a line is always the element's own. A variable or
 * literal source may carry the position of its input box right after it. An element or box without `AT` is placed by
 * the layout. An input box wired to several pins prints its position wherever it is named: one text at one position is
 * one box, at another position it is another box. A position after an `@id` source is read and dropped: a wire has no
 * box.
 *
 * An OUT, INOUT or CONNECTOR line whose last source is a variable or literal takes both positions or none:
 * `@o1 = OUT Motor := Start AT 0,3 AT 11,3` (the input box, then the element) or `@o1 = OUT Motor := Start`. One `AT`
 * there is refused, since it could be either. An `AT` before `ORDER` with none after it is refused too.
 *
 * A comment line heads the lines after it, up to the next comment: without `AT` it is placed above the element of
 * its next line, and a diagram prints each comment before the line of the nearest element at or below its top.
 */

import { isLiteral, isPinValue, isVariableReference, printRaw, readRaw } from '../ladder-text/syntax'

export interface Position {
  line: number
  column: number
}

/** A top-left corner in grid units. */
export interface GridPoint {
  x: number
  y: number
}

export type FbdSource =
  | { kind: 'element'; id: string; pin?: string; at: Position }
  | { kind: 'expr'; text: string; at: Position; place?: GridPoint }

export interface FbdPin {
  pin: string
  /** One source per wire into the pin, in wire order; never empty. */
  sources: FbdSource[]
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
      place?: GridPoint
    }
  | {
      kind: 'out' | 'inout'
      id: string
      expr: string
      sources: FbdSource[]
      order: number
      at: Position
      place?: GridPoint
    }
  | { kind: 'in'; id: string; expr: string; order: number; at: Position; place?: GridPoint }
  | { kind: 'connector'; id: string; name: string; sources: FbdSource[]; at: Position; place?: GridPoint }
  | { kind: 'continuation'; id: string; name: string; at: Position; place?: GridPoint }
  | { kind: 'comment'; id: string; text: string; at: Position; place?: GridPoint }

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
const PLACE_SUFFIX = /\s+AT\s+(-?\d+)\s*,\s*(-?\d+)\s*$/
const PLACE_AHEAD = /^\s+AT\s+-?\d/
const PLACE_HERE = /^\s+AT\s+(-?\d+)\s*,\s*(-?\d+)(?![\w.])/
const PLACE_HELP = 'a position is written AT x,y, in whole grid units'
const READONLY_HEAD = '(* READONLY: '
const ST_HEAD = '(* Structured Text equivalent:'
const PIN_STOPS: readonly string[] = [',', ')', '|']
const BOX_STOPS: readonly string[] = ['|']

export const isFbdId = (text: string): boolean => /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(text)

/* ───────────────────────────── printing ───────────────────────────── */

const isName = (text: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*$/.test(text)
/** What an OUT or INOUT box can name without back-ticks. */
const isTarget = (text: string): boolean => isVariableReference(text) && !isLiteral(text)

/** Whether a line reads `text` back whole as one operand that ends at `stops`. */
function readsBack(text: string, stops: readonly string[]): boolean {
  try {
    const line = new Line(text, 1)
    return line.expr(stops, 'an operand').text === text && line.done()
  } catch (error) {
    if (error instanceof FbdTextError) return false
    throw error
  }
}

const printName = (name: string): string => (isName(name) ? name : printRaw(name))
const printValue = (text: string, stops: readonly string[]): string =>
  isPinValue(text) && readsBack(text, stops) ? text : printRaw(text)
const printTarget = (text: string): string => (isTarget(text) && readsBack(text, [':=']) ? text : printRaw(text))

/** A whole number of grid units, with no negative zero. */
const unit = (value: number): number => Math.round(value) || 0
const withPlace = (text: string, place: GridPoint | undefined): string =>
  place ? `${text} AT ${unit(place.x)},${unit(place.y)}` : text

const printSource = (source: FbdSource, stops: readonly string[]): string =>
  source.kind === 'expr'
    ? withPlace(printValue(source.text, stops), source.place)
    : `@${source.id}${source.pin !== undefined ? `.${printName(source.pin)}` : ''}`

const printSources = (sources: readonly FbdSource[], stops: readonly string[]): string =>
  sources.map((source) => printSource(source, stops)).join(' | ')

/** ` := a | b` for the wires into a box or a connector, or nothing when it has none. */
const printFeed = (sources: readonly FbdSource[]): string =>
  sources.length > 0 ? ` := ${printSources(sources, BOX_STOPS)}` : ''

const withOrder = (text: string, order: number): string => (order > 0 ? `${text} ORDER ${order}` : text)

export function printElement(element: FbdElement): string {
  return withPlace(printBody(element), element.place)
}

function printBody(element: FbdElement): string {
  const head = `@${element.id} = `
  switch (element.kind) {
    case 'block': {
      const pins = element.pins.map((pin) => `${printName(pin.pin)} := ${printSources(pin.sources, PIN_STOPS)}`)
      if (element.executionControl && !element.pins.some((pin) => pin.pin === 'EN')) pins.push('EN')
      const type = printName(element.type)
      const callee = element.instance !== undefined ? `${printName(element.instance)}:${type}` : type
      return withOrder(`${head}${callee}(${pins.join(', ')})`, element.order)
    }
    case 'out':
    case 'inout': {
      return withOrder(
        `${head}${element.kind.toUpperCase()} ${printTarget(element.expr)}${printFeed(element.sources)}`,
        element.order,
      )
    }
    case 'in':
      return withOrder(`${head}IN ${printValue(element.expr, [])}`, element.order)
    case 'connector':
      return `${head}CONNECTOR ${printName(element.name)}${printFeed(element.sources)}`
    case 'continuation':
      return `${head}CONTINUATION ${printName(element.name)}`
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

  /** The back-ticked text at the cursor, verbatim, or undefined when the cursor is not on one. */
  raw(): string | undefined {
    this.skipSpace()
    if (this.text[this.index] !== '`') return undefined
    const raw = readRaw(this.text.slice(this.index))
    if (!raw) this.fail('back-ticked text is not closed with `')
    this.index += raw.length
    return raw.value
  }

  /** A connector or instance name: a word, or any text between back-ticks. */
  name(what: string): string {
    return this.raw() ?? this.word(what)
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
  expr(stops: readonly string[], what: string, beforePlace = false): { text: string; at: Position } {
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
      else if (beforePlace && depth === 0 && /\s/.test(char) && PLACE_AHEAD.test(this.text.slice(this.index))) break
    }
    if (quote) this.fail('a quoted literal is not closed', start)
    const text = this.text.slice(start, this.index).trim()
    if (text === '') this.fail(`expected ${what}, found ${this.found()}`, start)
    return { text, at: this.at(start) }
  }

  /** A variable box's content: a variable reference or a literal, nothing that has to be evaluated. */
  value(stops: readonly string[], what: string): { text: string; at: Position } {
    this.skipSpace()
    const at = this.at()
    const raw = this.raw()
    if (raw !== undefined) return { text: raw, at }
    const value = this.expr(stops, what, true)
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
    const raw = this.raw()
    if (raw !== undefined) return raw
    const { text, at } = this.expr([':='], 'a variable', true)
    if (isLiteral(text)) this.fail(`${kind} needs a variable to write to, not the literal ${text}`, at.column - 1)
    if (/\s/.test(text)) this.fail(`a variable cannot contain spaces: ${text}`, at.column - 1)
    if (!isVariableReference(text)) this.fail(`${kind} needs a variable to write to, not '${text}'`, at.column - 1)
    return text
  }

  /** The `AT x,y` at the cursor, or undefined when the cursor is not on one. */
  place(): GridPoint | undefined {
    const rest = this.text.slice(this.index)
    if (!PLACE_AHEAD.test(rest)) return undefined
    const match = PLACE_HERE.exec(rest)
    if (!match) this.fail(PLACE_HELP, this.index + rest.search(/\S/))
    this.index += match[0].length
    return { x: Number(match[1]) || 0, y: Number(match[2]) || 0 }
  }

  /** The sources of a pin, a box or a connector: one, or several joined by `|`. */
  sources(stops: readonly string[]): FbdSource[] {
    const sources = [this.source(stops)]
    while (this.peek('|')) {
      this.expect('|')
      sources.push(this.source(stops))
    }
    return sources
  }

  source(stops: readonly string[]): FbdSource {
    this.skipSpace()
    const at = this.at()
    if (this.text[this.index] === '@') {
      this.index++
      const id = this.word('an element id after @')
      const pin =
        this.text[this.index] !== '.'
          ? undefined
          : (this.index++, this.text[this.index] === '`' ? this.name('') : this.word('a pin name after .'))
      // A position left behind by the input box this source replaced: a wire has none.
      this.place()
      return pin === undefined ? { kind: 'element', id, at } : { kind: 'element', id, pin, at }
    }
    const raw = this.raw()
    if (raw === '') this.fail('expected a source, found empty back-ticks', at.column - 1)
    if (raw !== undefined) return this.placed({ kind: 'expr', text: raw, at })
    const value = this.expr(stops, 'a source', true)
    if (!isPinValue(value.text)) {
      this.fail(`an FBD pin takes a variable, a literal or @element.PIN, not '${value.text}'`, value.at.column - 1)
    }
    return this.placed({ kind: 'expr', ...value })
  }

  private placed(source: Extract<FbdSource, { kind: 'expr' }>): FbdSource {
    const place = this.place()
    return place ? { ...source, place } : source
  }
}

function parseBlock(line: Line, id: string, order: number, at: Position): FbdElement {
  const first = line.name('OUT, INOUT, IN, CONNECTOR, CONTINUATION, COMMENT or a block')
  let type = first
  let instance: string | undefined
  if (line.peek(':')) {
    line.expect(':')
    instance = first
    type = line.name('a block type after the instance name')
  }
  line.expect('(')
  const pins: FbdPin[] = []
  let executionControl = false
  const seen = new Set<string>()
  if (!line.peek(')')) {
    for (;;) {
      line.skipSpace()
      const pinAt = line.at()
      const pin = line.name('a pin name')
      if (pin === 'EN' && (line.peek(',') || line.peek(')'))) {
        executionControl = true
      } else {
        line.expect(':=')
        const upper = pin.toUpperCase()
        if (seen.has(upper)) line.fail(`pin ${pin} is bound twice`, pinAt.column - 1)
        seen.add(upper)
        if (upper === 'EN') executionControl = true
        pins.push({ pin, sources: line.sources(PIN_STOPS), at: pinAt })
      }
      if (line.peek(')')) break
      line.expect(',')
    }
  }
  line.expect(')')
  return { kind: 'block', id, type, instance, executionControl, pins, order, at }
}

const afterSpace = (match: RegExpExecArray): number => match.index + match[0].search(/\S/)
const orderText = (order: number): string => (order > 0 ? ` ORDER ${order}` : '')

/** Refuses the one `AT` after the variable or literal that ends a box or connector line: either position. */
function refuseLonePlace(
  line: Line,
  body: string,
  sources: readonly FbdSource[],
  order: number,
  place: RegExpExecArray,
): void {
  const last = sources[sources.length - 1]
  if (last?.kind !== 'expr' || last.place) return
  const head = body.trim()
  line.fail(
    `this AT could be the position of the element or of its input box ${last.text}: write both, the input box first, as in '${head} AT bx,by${orderText(order)} AT ex,ey', or neither, as in '${head}${orderText(order)}', and both are placed for you`,
    afterSpace(place),
  )
}

/** Refuses an `AT` written before `ORDER` when none follows it. */
function refuseEarlyPlace(line: Line, body: string, order: number): void {
  const early = PLACE_SUFFIX.exec(body)
  if (!early) return
  const head = body.slice(0, early.index).trim()
  const feed = Math.max(head.lastIndexOf(':=') + 2, head.lastIndexOf('|') + 1)
  const boxLine =
    /^@\w+\s*=\s*(OUT|INOUT)\s/.test(head) && head.includes(':=') && !head.slice(feed).trim().startsWith('@')
  const shape = boxLine
    ? `after a variable or literal source it is the position of the input box, so write both, as in '${head} AT bx,by${orderText(order)} AT ex,ey', or neither, as in '${head}${orderText(order)}'`
    : `write '${head}${orderText(order)} AT ${early[1]},${early[2]}'`
  line.fail(`AT comes after ORDER: ${shape}`, afterSpace(early))
}

function parseElement(line: Line): FbdElement {
  line.skipSpace()
  const at = line.at()
  line.expect('@')
  const id = line.word('an element id')
  if (!isFbdId(id)) line.fail(`element id ${id} is longer than 32 characters`, at.column)
  line.expect('=')

  const placeMatch = PLACE_SUFFIX.exec(line.text)
  const place = placeMatch ? { x: Number(placeMatch[1]) || 0, y: Number(placeMatch[2]) || 0 } : undefined
  const unplaced = placeMatch ? line.text.slice(0, placeMatch.index) : line.text
  const commentLine = /^\s*COMMENT\s/.test(line.text.slice(line.index))
  const orderMatch = commentLine ? null : ORDER_SUFFIX.exec(unplaced)
  const order = orderMatch ? Number(orderMatch[1]) : 0
  const end = orderMatch ? orderMatch.index : unplaced.length
  const body = new Line(line.text.slice(0, end), line.number)
  body.index = line.index
  if (orderMatch && !placeMatch) refuseEarlyPlace(line, body.text, order)

  let element: FbdElement
  const outKind = body.keyword('INOUT') ? 'inout' : body.keyword('OUT') ? 'out' : undefined
  if (outKind !== undefined) {
    const kind = outKind
    const text = body.target(kind.toUpperCase())
    const sources = body.peek(':=') ? (body.expect(':='), body.sources(BOX_STOPS)) : []
    if (placeMatch && body.done()) refuseLonePlace(line, body.text, sources, order, placeMatch)
    element = { kind, id, expr: text, sources, order, at }
  } else if (body.keyword('IN')) {
    element = { kind: 'in', id, expr: body.value([], 'a variable or literal').text, order, at }
  } else if (body.keyword('CONNECTOR')) {
    const name = body.name('a connector name')
    const sources = body.peek(':=') ? (body.expect(':='), body.sources(BOX_STOPS)) : []
    if (placeMatch && body.done()) refuseLonePlace(line, body.text, sources, order, placeMatch)
    element = { kind: 'connector', id, name, sources, at }
  } else if (body.keyword('CONTINUATION')) {
    element = { kind: 'continuation', id, name: body.name('a connector name'), at }
  } else if (body.keyword('COMMENT')) {
    body.skipSpace()
    const start = body.index
    const match = /^"(?:[^"\\]|\\.)*"/.exec(body.text.slice(start))
    if (!match) throw new FbdTextError(body.at(start), 'expected a "quoted" comment')
    body.index += match[0].length
    element = { kind: 'comment', id, text: commentText(match[0], body.at(start)), at }
  } else {
    body.skipSpace()
    element = parseBlock(body, id, order, at)
  }
  if (!body.done()) body.fail(body.keyword('AT') ? PLACE_HELP : `unexpected ${body.found()}`)
  if (order > 0 && (element.kind === 'connector' || element.kind === 'continuation' || element.kind === 'comment')) {
    line.fail(`${element.kind} takes no ORDER`, orderMatch?.index ?? 0)
  }
  return place ? { ...element, place } : element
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
