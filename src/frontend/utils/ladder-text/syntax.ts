/**
 * Ladder text form: one deterministic line per rung, no layout.
 *
 *   RUNG <id> ["comment"]
 *     (Start | Motor) & !Stop -> Motor;
 *   RUNG <id> READONLY ["comment"]
 *     (* READONLY: reason *)
 *     (* Structured Text equivalent *);
 *
 * Contacts: `X` normally open, `!X` normally closed, `/X` rising edge, `\X` falling edge.
 * Coils: `-> X`, `-> !X` negated, `-> /X` rising, `-> \X` falling, `-> +X` set, `-> -X` reset.
 * Blocks: `Instance:Type(PIN := value, PIN => variable)` for function blocks, `Type(...)` for functions;
 * a bare `EN` in the pin list turns on execution control. `&` is series, `|` parallel, parentheses group.
 * A pin value is a variable reference or a literal; a network of contacts or coils on a pin goes in `{ }`.
 * Text that is neither, such as an expression typed in the editor or a name left empty, goes between back-ticks and
 * is carried verbatim: `R := \`NOT(Manual)\``, a contact `\`a OR b\``, an unnamed contact ` \`\` `.
 */

import { getLiteralType } from '../keywords'

export interface Position {
  line: number
  column: number
}

export type ContactVariant = 'default' | 'negated' | 'risingEdge' | 'fallingEdge'
export type CoilVariant = ContactVariant | 'set' | 'reset'

export interface ContactExpr {
  kind: 'contact'
  name: string
  variant: ContactVariant
  at: Position
}

export interface CoilExpr {
  kind: 'coil'
  name: string
  variant: CoilVariant
  at: Position
}

export interface PinBinding {
  pin: string
  direction: 'input' | 'output'
  /** A variable or literal; empty when `network` is set. */
  value: string
  /** Elements wired between the rail and the pin, written `{ ... }`. */
  network?: SeriesExpr
  at: Position
}

export interface BlockExpr {
  kind: 'block'
  type: string
  instance: string | undefined
  executionControl: boolean
  pins: PinBinding[]
  at: Position
}

export interface SeriesExpr {
  kind: 'series'
  items: LadderExpr[]
  at: Position
}

export interface ParallelExpr {
  kind: 'parallel'
  branches: SeriesExpr[]
  at: Position
}

export type LadderExpr = ContactExpr | CoilExpr | BlockExpr | SeriesExpr | ParallelExpr

export type RungText =
  | { kind: 'rung'; id: string; comment: string; body: SeriesExpr; at: Position }
  | { kind: 'readonly'; id: string; comment: string; reason: string; st: string; at: Position }

export class LadderTextError extends Error {
  constructor(
    readonly at: Position,
    readonly reason: string,
  ) {
    super(`line ${at.line}, column ${at.column}: ${reason}`)
  }
}

/** Nesting deeper than this is refused: no editor-drawn rung comes close, and recursion stays bounded. */
export const MAX_NESTING = 64

const CONTACT_PREFIX: Record<ContactVariant, string> = { default: '', negated: '!', risingEdge: '/', fallingEdge: '\\' }
const COIL_PREFIX: Record<CoilVariant, string> = { ...CONTACT_PREFIX, set: '+', reset: '-' }

const RAW_ESCAPES: Record<string, string> = { '\\': '\\\\', '`': '\\`', '\n': '\\n', '\r': '\\r' }
const RAW_UNESCAPES: Record<string, string> = { n: '\n', r: '\r' }
const RAW_OPERAND = /^`(?:[^`\\\n]|\\.)*`/

/** `text` between back-ticks, on one line: how the text forms carry what is not a name or a value of their grammar. */
export const printRaw = (text: string): string => `\`${text.replace(/[\\`\n\r]/g, (char) => RAW_ESCAPES[char])}\``

/** The back-ticked operand that opens `text`, with what it stands for, or undefined when there is none. */
export function readRaw(text: string): { length: number; value: string } | undefined {
  const match = RAW_OPERAND.exec(text)
  if (!match) return undefined
  const value = match[0].slice(1, -1).replace(/\\(.)/g, (_, char: string) => RAW_UNESCAPES[char] ?? char)
  return { length: match[0].length, value }
}

/** Whether the scanner reads `text` back as one name: a contact, a coil or an instance written without back-ticks. */
function isBareName(text: string, keywords = false): boolean {
  if (!keywords && isOperatorKeyword(text)) return false
  try {
    const scanner = new Scanner(text)
    const token = scanner.next()
    return token.kind === 'word' && token.text === text && scanner.next().kind === 'end'
  } catch (error) {
    if (error instanceof LadderTextError) return false
    throw error
  }
}

/** Whether the scanner reads `text` back as one pin value written without back-ticks. */
function isBareValue(text: string): boolean {
  if (!isPinValue(text)) return false
  try {
    return new Scanner(`${text})`).value().text === text
  } catch (error) {
    if (error instanceof LadderTextError) return false
    throw error
  }
}

const printName = (name: string): string => (isBareName(name) ? name : printRaw(name))
const printType = (type: string): string => (isBareName(type, true) ? type : printRaw(type))
const printValue = (value: string): string => (isBareValue(value) ? value : printRaw(value))

const printPin = (pin: PinBinding): string =>
  `${pin.pin} ${pin.direction === 'input' ? ':=' : '=>'} ${pin.network === undefined ? printValue(pin.value) : `{${printSeries(pin.network)}}`}`

function printBlock(block: BlockExpr): string {
  const pins = [...(block.executionControl ? ['EN'] : []), ...block.pins.map(printPin)]
  const type = printType(block.type)
  const head = block.instance === undefined ? type : `${printName(block.instance)}:${type}`
  return `${head}(${pins.join(', ')})`
}

function printSeries(series: SeriesExpr): string {
  return series.items
    .map((item, index) => {
      const text = printExpr(item)
      if (index === 0) return text
      return item.kind === 'coil' ? ` ${text}` : ` & ${text}`
    })
    .join('')
}

function printExpr(expr: LadderExpr): string {
  switch (expr.kind) {
    case 'contact':
      return `${CONTACT_PREFIX[expr.variant]}${printName(expr.name)}`
    case 'coil':
      return `-> ${COIL_PREFIX[expr.variant]}${printName(expr.name)}`
    case 'block':
      return printBlock(expr)
    case 'series':
      return printSeries(expr)
    case 'parallel':
      return `(${expr.branches.map(printSeries).join(' | ')})`
  }
}

const printComment = (comment: string): string => (comment === '' ? '' : ` ${JSON.stringify(comment)}`)

const READONLY_REASON = /^\s*READONLY:\s?/
/** A name that opens a rung and would read as the READONLY keyword. */
const LEADING_READONLY = /^READONLY(?![A-Za-z0-9_.[])/i

const inComment = (text: string): string => text.replace(/\*\)/g, '* )')

/** The text of one rung; equal rungs always print equal text. */
export function printRung(rung: RungText): string {
  if (rung.kind === 'readonly') {
    const st = inComment(rung.st.trimEnd())
    const lines = st === '' ? [] : st.split('\n').map((line) => `    ${line}`)
    const reason = inComment(rung.reason.replace(/\s+/g, ' ').trim())
    return [
      `RUNG ${rung.id} READONLY${printComment(rung.comment)}`,
      ...(reason === '' ? [] : [`  (* READONLY: ${reason} *)`]),
      '  (* Structured Text equivalent:',
      ...lines,
      '  *);',
    ].join('\n')
  }
  const body = printSeries(rung.body)
  const leading = LEADING_READONLY.exec(body)
  const guarded = leading ? `${printRaw(leading[0])}${body.slice(leading[0].length)}` : body
  return `RUNG ${rung.id}${printComment(rung.comment)}\n  ${guarded};`
}

/* ───────────────────────────── pin values ───────────────────────────── */

const REFERENCE_HEAD = /^(?:%[IQM][XBWDL]?\d+(?:\.\d+)*|[A-Za-z_][A-Za-z0-9_]*)/
const REFERENCE_FIELD = /^\.[A-Za-z_][A-Za-z0-9_]*/
const INDEX_BODY = /^[A-Za-z0-9_.,+\-*%#\s[\]]+$/
const NUMBER_LITERAL = /^[+-]?\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?$/
const BASED_LITERAL = /^[+-]?\d+#[0-9A-Fa-f_]+$/
const TYPED_LITERAL = /^[A-Za-z_][A-Za-z0-9_]*#[+-]?[A-Za-z0-9_.:#+-]+$/
const STRING_LITERAL = /^(?:[A-Za-z_][A-Za-z0-9_]*#)?(?:'(?:[^'$]|\$.)*'|"(?:[^"$]|\$.)*")$/

/** The length of the `[...]` that opens `text`, brackets balanced, or 0 when it is not an index. */
function indexLength(text: string): number {
  let depth = 0
  for (let length = 0; length < text.length; length++) {
    if (text[length] === '[') depth++
    else if (text[length] === ']' && --depth === 0) {
      return INDEX_BODY.test(text.slice(1, length)) ? length + 1 : 0
    }
  }
  return 0
}

/** A variable reference: an identifier or `%` address followed by any `.field` and `[index]` parts. */
export function isVariableReference(text: string): boolean {
  const head = REFERENCE_HEAD.exec(text)
  if (!head) return false
  let rest = text.slice(head[0].length)
  while (rest !== '') {
    const field = REFERENCE_FIELD.exec(rest)
    const length = field ? field[0].length : rest.startsWith('[') ? indexLength(rest) : 0
    if (length === 0) return false
    rest = rest.slice(length)
  }
  return true
}

/** A literal: a number, a based or typed literal such as `16#FF`, `T#2s` or `INT#5`, or a quoted string. */
export function isLiteral(text: string): boolean {
  if (/['"]/.test(text)) return STRING_LITERAL.test(text)
  return (
    getLiteralType(text) !== undefined ||
    NUMBER_LITERAL.test(text) ||
    BASED_LITERAL.test(text) ||
    TYPED_LITERAL.test(text)
  )
}

/** What a block pin can be bound to without a network: a literal or a variable reference. */
export const isPinValue = (text: string): boolean => isLiteral(text) || isVariableReference(text)

/* ───────────────────────────── parser ───────────────────────────── */

type TokenKind = 'word' | 'raw' | 'string' | 'value' | 'symbol' | 'stComment' | 'end'

interface Token {
  kind: TokenKind
  text: string
  at: Position
}

const WORD = /^[A-Za-z0-9_]+/
const ADDRESS = /^%[IQM][XBWDL]?\d+(?:\.\d+)*/
const RUNG_ID_PART = /^[A-Za-z0-9_]+$/
const OPERATOR_KEYWORDS: readonly string[] = ['AND', 'OR', 'NOT']
const COMMENT_IN_RUNG = 'comments are not allowed inside a rung: write the text in its header, RUNG id "comment"'
const KEYWORD_OPERATOR = 'use & | ! instead of AND OR NOT'
const SEVERAL_COILS =
  '-> takes one variable: write several coils as `& (-> X | -> Y)` in parallel or `-> X -> Y` in a row'

const isOperatorKeyword = (text: string): boolean => OPERATOR_KEYWORDS.includes(text.toUpperCase())

class Scanner {
  private index = 0
  private line = 1
  private column = 1

  constructor(private readonly text: string) {}

  position(): Position {
    return { line: this.line, column: this.column }
  }

  private advance(count: number): string {
    const taken = this.text.slice(this.index, this.index + count)
    for (const char of taken) {
      if (char === '\n') {
        this.line++
        this.column = 1
      } else {
        this.column++
      }
    }
    this.index += count
    return taken
  }

  private skipSpace(): void {
    for (;;) {
      const match = /^\s+/.exec(this.text.slice(this.index))
      if (match) {
        this.advance(match[0].length)
        continue
      }
      return
    }
  }

  private rest(): string {
    return this.text.slice(this.index)
  }

  peekChar(): string {
    this.skipSpace()
    return this.text[this.index] ?? ''
  }

  /** The next token; `(*` starts a comment block that runs to its `*)`. */
  next(): Token {
    this.skipSpace()
    const at = this.position()
    const rest = this.rest()
    if (rest === '') return { kind: 'end', text: '', at }
    if (rest.startsWith('//')) throw new LadderTextError(at, COMMENT_IN_RUNG)
    if (rest.startsWith('(*')) {
      const end = rest.indexOf('*)')
      if (end < 0) throw new LadderTextError(at, 'comment is not closed with *)')
      return { kind: 'stComment', text: this.advance(end + 2).slice(2, -2), at }
    }
    if (rest.startsWith('"')) return { kind: 'string', text: this.string(at), at }
    if (rest.startsWith('`')) return { kind: 'raw', text: this.raw(at), at }
    if (rest.startsWith('->') || rest.startsWith(':=') || rest.startsWith('=>')) {
      return { kind: 'symbol', text: this.advance(2), at }
    }
    const address = ADDRESS.exec(rest)
    if (address) return { kind: 'word', text: this.advance(address[0].length), at }
    const word = WORD.exec(rest)
    if (word) return { kind: 'word', text: this.advance(word[0].length) + this.accessorTail(), at }
    return { kind: 'symbol', text: this.advance(1), at }
  }

  private string(at: Position): string {
    const match = /^"(?:[^"\\\n]|\\.)*"/.exec(this.rest())
    if (!match) throw new LadderTextError(at, 'string is not closed')
    const raw = this.advance(match[0].length)
    try {
      const value: unknown = JSON.parse(raw)
      if (typeof value === 'string') return value
    } catch {
      // reported below
    }
    throw new LadderTextError(at, 'invalid string escape')
  }

  private raw(at: Position): string {
    const raw = readRaw(this.rest())
    if (!raw) throw new LadderTextError(at, 'back-ticked text is not closed with ` on the same line')
    this.advance(raw.length)
    return raw.value
  }

  /** A variable reference after its first word: `.field` and `[index]` parts, kept verbatim. */
  private accessorTail(): string {
    let tail = ''
    for (;;) {
      const rest = this.rest()
      const field = /^\.[A-Za-z_][A-Za-z0-9_]*/.exec(rest)
      if (field) {
        tail += this.advance(field[0].length)
        continue
      }
      if (rest.startsWith('[')) {
        const close = rest.indexOf(']')
        if (close < 0) throw new LadderTextError(this.position(), 'index is not closed with ]')
        tail += this.advance(close + 1)
        continue
      }
      return tail
    }
  }

  /** A pin value: everything up to a `,` or `)` outside quotes and brackets. */
  value(): Token {
    this.skipSpace()
    const at = this.position()
    const rest = this.rest()
    let depth = 0
    let quote: string | undefined
    let length = 0
    for (; length < rest.length; length++) {
      const char = rest[length]
      if (quote) {
        if (char === '$') length++
        else if (char === quote) quote = undefined
        continue
      }
      if (char === "'" || char === '"') quote = char
      else if (char === '(' || char === '[') depth++
      else if ((char === ')' || char === ']') && depth > 0) depth--
      else if ((char === ',' || char === ')') && depth === 0) break
      else if (char === '\n' || char === ';') break
    }
    let text = rest.slice(0, length).trimEnd()
    if (text === '') throw new LadderTextError(at, 'a pin needs a value')
    // A value followed by something else than an operator is a missing `,` or `)`: only the value is taken.
    const [first] = text.split(/\s/)
    if (!isPinValue(text) && isPinValue(first) && !/^[|&]/.test(text.slice(first.length).trimStart())) text = first
    const comment = /\/\/|\(\*/.exec(
      text.replace(/'(?:[^'$]|\$.)*'|"(?:[^"$]|\$.)*"/g, (quoted) => ' '.repeat(quoted.length)),
    )
    if (comment) throw new LadderTextError({ line: at.line, column: at.column + comment.index }, COMMENT_IN_RUNG)
    this.advance(text.length)
    return { kind: 'value', text, at }
  }
}

class Parser {
  private readonly scanner: Scanner
  private lookahead: Token

  constructor(text: string) {
    this.scanner = new Scanner(text)
    this.lookahead = this.scanner.next()
  }

  private take(): Token {
    const token = this.lookahead
    this.lookahead = this.scanner.next()
    return token
  }

  private expect(text: string): Token {
    const token = this.take()
    if (token.text !== text || token.kind !== 'symbol') {
      throw unexpected(token, `expected '${text}', found ${describe(token)}`)
    }
    return token
  }

  rungs(): RungText[] {
    const rungs: RungText[] = []
    while (this.lookahead.kind !== 'end') rungs.push(this.rung())
    return rungs
  }

  private rung(): RungText {
    const keyword = this.take()
    if (keyword.kind !== 'word' || keyword.text.toUpperCase() !== 'RUNG') {
      throw unexpected(keyword, `expected RUNG, found ${describe(keyword)}`)
    }
    const idToken = this.take()
    if (idToken.at.line !== keyword.at.line || idToken.kind !== 'word' || !RUNG_ID_PART.test(idToken.text)) {
      throw new LadderTextError(
        idToken.at,
        'a rung needs an identifier of letters, digits and _, with - only between them',
      )
    }
    let id = idToken.text
    // A `-` belongs to the identifier only when it touches it: `a-b`, never `a - b` or a `-` on the next line.
    const { line } = keyword.at
    let end = idToken.at.column + idToken.text.length
    while (isSymbol(this.lookahead, '-') && this.lookahead.at.line === line && this.lookahead.at.column === end) {
      this.take()
      const part = this.take()
      if (
        part.kind !== 'word' ||
        part.at.line !== line ||
        part.at.column !== end + 1 ||
        !RUNG_ID_PART.test(part.text)
      ) {
        throw new LadderTextError(part.at, 'invalid rung identifier: - goes between letters, digits or _')
      }
      id += `-${part.text}`
      end = part.at.column + part.text.length
    }
    let readonly = false
    if (this.lookahead.kind === 'word' && this.lookahead.text.toUpperCase() === 'READONLY') {
      this.take()
      readonly = true
    }
    const comment = this.lookahead.kind === 'string' ? this.take().text : ''
    if (readonly) {
      let reason = ''
      if (this.lookahead.kind === 'stComment' && READONLY_REASON.test(this.lookahead.text)) {
        reason = this.take().text.replace(READONLY_REASON, '').trim()
      }
      const st = this.lookahead.kind === 'stComment' ? stEquivalentBody(this.take().text) : ''
      this.expect(';')
      return { kind: 'readonly', id, comment, reason, st, at: keyword.at }
    }
    // An empty rung is just its terminator: the rails with nothing between them.
    const body: SeriesExpr = isSymbol(this.lookahead, ';')
      ? { kind: 'series', items: [], at: this.lookahead.at }
      : this.series(0)
    this.expect(';')
    return { kind: 'rung', id, comment, body, at: keyword.at }
  }

  private series(depth: number): SeriesExpr {
    if (depth > MAX_NESTING) throw new LadderTextError(this.lookahead.at, `branches nest deeper than ${MAX_NESTING}`)
    const at = this.lookahead.at
    const items: LadderExpr[] = []
    // A group in parentheses with no `|` is part of this series: `A & (B & C)` is `A & B & C`.
    const add = (expr: LadderExpr): void => {
      if (expr.kind === 'series') items.push(...expr.items)
      else items.push(expr)
    }
    add(this.factor(depth))
    for (;;) {
      if (isSymbol(this.lookahead, '&')) {
        this.take()
        add(this.factor(depth))
      } else if (isSymbol(this.lookahead, '->')) {
        add(this.factor(depth))
      } else {
        return { kind: 'series', items, at }
      }
    }
  }

  /** An element, a parallel group, or a series in parentheses, which the caller splices into its own series. */
  private factor(depth: number): LadderExpr {
    const token = this.lookahead
    if (isSymbol(token, '(')) return this.group(depth)
    if (isSymbol(token, '->')) {
      this.take()
      const variant = this.prefix(COIL_PREFIX)
      if (isSymbol(this.lookahead, '(')) throw new LadderTextError(this.lookahead.at, SEVERAL_COILS)
      const name = this.reference('a coil needs a variable')
      return { kind: 'coil', name, variant, at: token.at }
    }
    const variant = this.prefix(CONTACT_PREFIX)
    if (variant !== 'default') {
      if (isSymbol(this.lookahead, '(')) {
        // `!(A)` is `!A`; a prefix on anything wider than one plain contact is refused.
        const group = this.group(depth)
        const [only] = group.kind === 'series' ? group.items : []
        if (
          group.kind === 'series' &&
          group.items.length === 1 &&
          only.kind === 'contact' &&
          only.variant === 'default'
        ) {
          return { kind: 'contact', name: only.name, variant, at: token.at }
        }
        const symbol = CONTACT_PREFIX[variant]
        const rewrite = variant === 'negated' ? ': write !(B | C) as !B & !C, and !(B & C) as (!B | !C)' : ''
        throw new LadderTextError(token.at, `${symbol} applies to one contact, not to a group${rewrite}`)
      }
      return { kind: 'contact', name: this.reference('a contact needs a variable'), variant, at: token.at }
    }
    if (token.kind !== 'word' && token.kind !== 'raw') {
      throw unexpected(token, `expected an element, found ${describe(token)}`)
    }
    this.take()
    if (isSymbol(this.lookahead, ':') && this.scanner.peekChar() !== '=') {
      this.take()
      const type = this.take()
      if (type.kind !== 'word' && type.kind !== 'raw')
        throw new LadderTextError(type.at, 'expected the function block type after :')
      return this.block(type.text, token.text, token.at, depth)
    }
    if (isSymbol(this.lookahead, '(')) return this.block(token.text, undefined, token.at, depth)
    if (token.kind === 'word' && isOperatorKeyword(token.text)) throw new LadderTextError(token.at, KEYWORD_OPERATOR)
    return { kind: 'contact', name: token.text, variant: 'default', at: token.at }
  }

  /**
   * `( ... )`: a parallel group when it holds `|`, otherwise the series inside it, so redundant parentheses build
   * the same diagram as the text without them. `&` binds tighter than `|`.
   */
  private group(depth: number): ParallelExpr | SeriesExpr {
    const open = this.take()
    if (isSymbol(this.lookahead, ')')) {
      throw new LadderTextError(open.at, 'empty parentheses: put contacts between them, or remove them')
    }
    const branches = [this.series(depth + 1)]
    while (isSymbol(this.lookahead, '|')) {
      this.take()
      if (isSymbol(this.lookahead, ')') || isSymbol(this.lookahead, '|')) {
        throw new LadderTextError(this.lookahead.at, 'a parallel branch is empty: put contacts on each side of |')
      }
      branches.push(this.series(depth + 1))
    }
    this.expect(')')
    if (branches.length === 1) return branches[0]
    // A last branch that is only a parallel is drawn as stacked branches of this one, and reads back that way.
    const last = branches[branches.length - 1]
    const [inner] = last.items
    if (last.items.length === 1 && inner.kind === 'parallel') branches.splice(-1, 1, ...inner.branches)
    return { kind: 'parallel', branches, at: open.at }
  }

  /** A variable reference: an identifier or address with its `.field` / `[index]` parts. */
  private reference(missing: string): string {
    const token = this.take()
    if (token.kind === 'raw') return token.text
    if (token.kind !== 'word') throw unexpected(token, missing)
    if (isOperatorKeyword(token.text)) throw new LadderTextError(token.at, KEYWORD_OPERATOR)
    return token.text
  }

  private prefix<T extends string>(prefixes: Record<T, string>): T | 'default' {
    for (const [variant, symbol] of Object.entries<string>(prefixes)) {
      if (symbol !== '' && isSymbol(this.lookahead, symbol)) {
        this.take()
        return isKey(prefixes, variant) ? variant : 'default'
      }
    }
    return 'default'
  }

  private block(type: string, instance: string | undefined, at: Position, depth: number): BlockExpr {
    const open = this.lookahead
    if (!isSymbol(open, '(')) throw new LadderTextError(open.at, `expected '(' after block ${type}`)
    const pins: PinBinding[] = []
    let executionControl = false
    // `AND(B, C)` or `NOT(B)` is the operator written as a keyword, not a block with named pins.
    const malformed = (token: Token, reason: string): LadderTextError =>
      instance === undefined && isOperatorKeyword(type)
        ? new LadderTextError(at, KEYWORD_OPERATOR)
        : unexpected(token, reason)
    // The pin list is scanned by hand: a value runs up to `,` or `)`.
    for (;;) {
      const token = this.scanner.next()
      if (isSymbol(token, ')') && pins.length === 0 && !executionControl) break
      if (token.kind !== 'word') throw malformed(token, `expected a pin name, found ${describe(token)}`)
      const arrow = this.scanner.next()
      if (token.text.toUpperCase() === 'EN' && (isSymbol(arrow, ',') || isSymbol(arrow, ')'))) {
        executionControl = true
        if (isSymbol(arrow, ')')) break
        continue
      }
      if (!isSymbol(arrow, ':=') && !isSymbol(arrow, '=>')) {
        throw malformed(arrow, `expected := or => after pin ${token.text}`)
      }
      const direction = arrow.text === ':=' ? 'input' : 'output'
      let separator: Token
      if (this.scanner.peekChar() === '{') {
        this.scanner.next()
        if (depth + 1 > MAX_NESTING) throw new LadderTextError(token.at, `branches nest deeper than ${MAX_NESTING}`)
        this.lookahead = this.scanner.next()
        const first = this.series(depth + 1)
        const branches = [first]
        while (isSymbol(this.lookahead, '|')) {
          this.take()
          branches.push(this.series(depth + 1))
        }
        // `{A | B}` reads as `{(A | B)}`: a network that is one parallel group.
        const network: SeriesExpr =
          branches.length === 1
            ? first
            : { kind: 'series', items: [{ kind: 'parallel', branches, at: first.at }], at: first.at }
        this.expect('}')
        const inner = direction === 'input' ? firstBlock(network) : undefined
        if (inner) {
          throw new LadderTextError(
            inner.at,
            `blocks are not allowed inside an input-pin network: ${inner.type} is in the network of pin ${token.text}, which takes contacts only`,
          )
        }
        pins.push({ pin: token.text, direction, value: '', network, at: token.at })
        separator = this.lookahead
      } else if (this.scanner.peekChar() === '`') {
        const raw = this.scanner.next()
        if (raw.text === '') throw new LadderTextError(raw.at, 'a pin needs a value')
        pins.push({ pin: token.text, direction, value: raw.text, at: token.at })
        separator = this.scanner.next()
      } else {
        const value = this.scanner.value()
        if (!isPinValue(value.text)) {
          const example = direction === 'input' ? `${token.text} := {${value.text}}` : `${token.text} => {-> X}`
          throw new LadderTextError(
            value.at,
            `pin ${token.text} takes a variable or a literal, not '${value.text}': wrap a contact network in { }, as in ${example}`,
          )
        }
        pins.push({ pin: token.text, direction, value: value.text, at: token.at })
        separator = this.scanner.next()
      }
      if (isSymbol(separator, ')')) break
      if (!isSymbol(separator, ','))
        throw new LadderTextError(separator.at, `expected , or ) found ${describe(separator)}`)
    }
    this.lookahead = this.scanner.next()
    return { kind: 'block', type, instance, executionControl, pins, at }
  }
}

/** The Structured Text inside a read-only rung's comment, without the label line and the printer's indentation. */
function stEquivalentBody(comment: string): string {
  const lines = comment.split('\n')
  if (/^\s*Structured Text equivalent:\s*$/.test(lines[0] ?? '')) lines.shift()
  while (lines.length > 0 && (lines[lines.length - 1] ?? '').trim() === '') lines.pop()
  return lines.map((line) => line.replace(/^ {1,4}/, '')).join('\n')
}

/** The first block of a network, at any depth of its branches. */
function firstBlock(expr: LadderExpr): BlockExpr | undefined {
  switch (expr.kind) {
    case 'block':
      return expr
    case 'series':
      return firstOf(expr.items)
    case 'parallel':
      return firstOf(expr.branches)
    default:
      return undefined
  }
}

function firstOf(items: readonly LadderExpr[]): BlockExpr | undefined {
  for (const item of items) {
    const found = firstBlock(item)
    if (found) return found
  }
  return undefined
}

/** The error for a token that cannot stand where it is, naming the usual mistake behind it when there is one. */
function unexpected(token: Token, fallback: string): LadderTextError {
  if (token.kind === 'stComment') return new LadderTextError(token.at, COMMENT_IN_RUNG)
  if (token.kind === 'word' && isOperatorKeyword(token.text)) return new LadderTextError(token.at, KEYWORD_OPERATOR)
  if (token.kind === 'symbol' && token.text === '|') {
    return new LadderTextError(token.at, 'parallel branches go in parentheses: (A | B)')
  }
  return new LadderTextError(token.at, fallback)
}

const isSymbol = (token: Token, text: string): boolean => token.kind === 'symbol' && token.text === text

function isKey<T extends string>(record: Record<T, string>, key: string): key is T {
  return Object.prototype.hasOwnProperty.call(record, key)
}

function describe(token: Token): string {
  if (token.kind === 'end') return 'the end of the text'
  return `'${token.text}'`
}

/** Parses the rungs of a Ladder text form; throws `LadderTextError` with the line and column of the first error. */
export function parseRungs(text: string): RungText[] {
  return new Parser(text).rungs()
}
