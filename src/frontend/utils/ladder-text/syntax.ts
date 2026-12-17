/**
 * Ladder text form: one deterministic line per rung, no layout.
 *
 *   RUNG <id> ["comment"]
 *     (Start | Motor) & !Stop -> Motor;
 *   RUNG <id> READONLY ["comment"]
 *     (* Structured Text equivalent *);
 *
 * Contacts: `X` normally open, `!X` normally closed, `/X` rising edge, `\X` falling edge.
 * Coils: `-> X`, `-> !X` negated, `-> /X` rising, `-> \X` falling, `-> +X` set, `-> -X` reset.
 * Blocks: `Instance:Type(PIN := value, PIN => variable)` for function blocks, `Type(...)` for functions;
 * a bare `EN` in the pin list turns on execution control. `&` is series, `|` parallel, parentheses group.
 */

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
  | { kind: 'readonly'; id: string; comment: string; st: string; at: Position }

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

const printPin = (pin: PinBinding): string =>
  `${pin.pin} ${pin.direction === 'input' ? ':=' : '=>'} ${pin.network === undefined ? pin.value : `{${printSeries(pin.network)}}`}`

function printBlock(block: BlockExpr): string {
  const pins = [...(block.executionControl ? ['EN'] : []), ...block.pins.map(printPin)]
  const head = block.instance === undefined ? block.type : `${block.instance}:${block.type}`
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
      return `${CONTACT_PREFIX[expr.variant]}${expr.name}`
    case 'coil':
      return `-> ${COIL_PREFIX[expr.variant]}${expr.name}`
    case 'block':
      return printBlock(expr)
    case 'series':
      return printSeries(expr)
    case 'parallel':
      return `(${expr.branches.map(printSeries).join(' | ')})`
  }
}

const printComment = (comment: string): string => (comment === '' ? '' : ` ${JSON.stringify(comment)}`)

/** The text of one rung; equal rungs always print equal text. */
export function printRung(rung: RungText): string {
  if (rung.kind === 'readonly') {
    const st = rung.st.trimEnd().replace(/\*\)/g, '* )')
    const lines = st === '' ? [] : st.split('\n').map((line) => `    ${line}`)
    return [
      `RUNG ${rung.id} READONLY${printComment(rung.comment)}`,
      '  (* Structured Text equivalent:',
      ...lines,
      '  *);',
    ].join('\n')
  }
  return `RUNG ${rung.id}${printComment(rung.comment)}\n  ${printSeries(rung.body)};`
}

export function printRungs(rungs: readonly RungText[]): string {
  return rungs.map(printRung).join('\n')
}

/* ───────────────────────────── parser ───────────────────────────── */

type TokenKind = 'word' | 'string' | 'value' | 'symbol' | 'stComment' | 'end'

interface Token {
  kind: TokenKind
  text: string
  at: Position
}

const WORD = /^[A-Za-z0-9_]+/
const ADDRESS = /^%[IQM][XBWDL]?\d+(?:\.\d+)*/
const RUNG_ID = /^[A-Za-z0-9_-]+$/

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
    if (rest.startsWith('(*')) {
      const end = rest.indexOf('*)')
      if (end < 0) throw new LadderTextError(at, 'comment is not closed with *)')
      return { kind: 'stComment', text: this.advance(end + 2).slice(2, -2), at }
    }
    if (rest.startsWith('"')) return { kind: 'string', text: this.string(at), at }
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
        if (char === quote) quote = undefined
        continue
      }
      if (char === "'" || char === '"') quote = char
      else if (char === '(' || char === '[') depth++
      else if ((char === ')' || char === ']') && depth > 0) depth--
      else if ((char === ',' || char === ')') && depth === 0) break
      else if (char === '\n' || char === ';') break
    }
    const text = rest.slice(0, length).trimEnd()
    if (text === '') throw new LadderTextError(at, 'a pin needs a value')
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
    if (token.text !== text) throw new LadderTextError(token.at, `expected '${text}', found ${describe(token)}`)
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
      throw new LadderTextError(keyword.at, `expected RUNG, found ${describe(keyword)}`)
    }
    const idToken = this.take()
    if (
      idToken.at.line !== keyword.at.line ||
      (idToken.kind !== 'word' && idToken.kind !== 'symbol') ||
      !RUNG_ID.test(idToken.text)
    ) {
      throw new LadderTextError(idToken.at, 'a rung needs an identifier of letters, digits, _ or -')
    }
    let id = idToken.text
    while (this.lookahead.kind === 'symbol' && this.lookahead.text === '-') {
      this.take()
      const part = this.take()
      if (!RUNG_ID.test(part.text)) throw new LadderTextError(part.at, 'invalid rung identifier')
      id += `-${part.text}`
    }
    let readonly = false
    if (this.lookahead.kind === 'word' && this.lookahead.text.toUpperCase() === 'READONLY') {
      this.take()
      readonly = true
    }
    const comment = this.lookahead.kind === 'string' ? this.take().text : ''
    if (readonly) {
      const st = this.lookahead.kind === 'stComment' ? stEquivalentBody(this.take().text) : ''
      this.expect(';')
      return { kind: 'readonly', id, comment, st, at: keyword.at }
    }
    // An empty rung is just its terminator: the rails with nothing between them.
    const body: SeriesExpr =
      this.lookahead.text === ';' ? { kind: 'series', items: [], at: this.lookahead.at } : this.series(0)
    this.expect(';')
    return { kind: 'rung', id, comment, body, at: keyword.at }
  }

  private series(depth: number): SeriesExpr {
    if (depth > MAX_NESTING) throw new LadderTextError(this.lookahead.at, `branches nest deeper than ${MAX_NESTING}`)
    const at = this.lookahead.at
    const items: LadderExpr[] = [this.factor(depth)]
    for (;;) {
      if (this.lookahead.text === '&') {
        this.take()
        items.push(this.factor(depth))
      } else if (this.lookahead.text === '->') {
        items.push(this.factor(depth))
      } else {
        return { kind: 'series', items, at }
      }
    }
  }

  private factor(depth: number): LadderExpr {
    const token = this.lookahead
    if (token.text === '(') {
      this.take()
      const branches = [this.series(depth + 1)]
      while (this.lookahead.text === '|') {
        this.take()
        branches.push(this.series(depth + 1))
      }
      this.expect(')')
      if (branches.length < 2)
        throw new LadderTextError(token.at, 'parentheses hold parallel branches: use | between two or more')
      // A last branch that is only a parallel is drawn as stacked branches of this one, and reads back that way.
      const last = branches[branches.length - 1]
      const [inner] = last.items
      if (last.items.length === 1 && inner.kind === 'parallel') branches.splice(-1, 1, ...inner.branches)
      return { kind: 'parallel', branches, at: token.at }
    }
    if (token.text === '->') {
      this.take()
      const variant = this.prefix(COIL_PREFIX)
      const name = this.reference('a coil needs a variable')
      return { kind: 'coil', name, variant, at: token.at }
    }
    const variant = this.prefix(CONTACT_PREFIX)
    if (variant !== 'default') {
      return { kind: 'contact', name: this.reference('a contact needs a variable'), variant, at: token.at }
    }
    if (token.kind !== 'word') throw new LadderTextError(token.at, `expected an element, found ${describe(token)}`)
    this.take()
    if (this.lookahead.text === ':' && this.scanner.peekChar() !== '=') {
      this.take()
      const type = this.take()
      if (type.kind !== 'word') throw new LadderTextError(type.at, 'expected the function block type after :')
      return this.block(type.text, token.text, token.at, depth)
    }
    if (this.lookahead.text === '(') return this.block(token.text, undefined, token.at, depth)
    return { kind: 'contact', name: token.text, variant: 'default', at: token.at }
  }

  /** A variable reference: an identifier or address with its `.field` / `[index]` parts. */
  private reference(missing: string): string {
    const token = this.take()
    if (token.kind !== 'word') throw new LadderTextError(token.at, missing)
    return token.text
  }

  private prefix<T extends string>(prefixes: Record<T, string>): T | 'default' {
    for (const [variant, symbol] of Object.entries<string>(prefixes)) {
      if (symbol !== '' && this.lookahead.kind === 'symbol' && this.lookahead.text === symbol) {
        this.take()
        return isKey(prefixes, variant) ? variant : 'default'
      }
    }
    return 'default'
  }

  private block(type: string, instance: string | undefined, at: Position, depth: number): BlockExpr {
    const open = this.lookahead
    if (open.text !== '(') throw new LadderTextError(open.at, `expected '(' after block ${type}`)
    const pins: PinBinding[] = []
    let executionControl = false
    // The pin list is scanned by hand: values are free text up to `,` or `)`.
    for (;;) {
      const token = this.scanner.next()
      if (token.text === ')' && pins.length === 0 && !executionControl) break
      if (token.kind !== 'word') throw new LadderTextError(token.at, `expected a pin name, found ${describe(token)}`)
      const arrow = this.scanner.next()
      if (token.text.toUpperCase() === 'EN' && (arrow.text === ',' || arrow.text === ')')) {
        executionControl = true
        if (arrow.text === ')') break
        continue
      }
      if (arrow.text !== ':=' && arrow.text !== '=>') {
        throw new LadderTextError(arrow.at, `expected := or => after pin ${token.text}`)
      }
      const direction = arrow.text === ':=' ? 'input' : 'output'
      let separator: Token
      if (this.scanner.peekChar() === '{') {
        this.scanner.next()
        if (depth + 1 > MAX_NESTING) throw new LadderTextError(token.at, `branches nest deeper than ${MAX_NESTING}`)
        this.lookahead = this.scanner.next()
        const first = this.series(depth + 1)
        const branches = [first]
        while (this.lookahead.text === '|') {
          this.take()
          branches.push(this.series(depth + 1))
        }
        // `{A | B}` reads as `{(A | B)}`: a network that is one parallel group.
        const network: SeriesExpr =
          branches.length === 1
            ? first
            : { kind: 'series', items: [{ kind: 'parallel', branches, at: first.at }], at: first.at }
        this.expect('}')
        pins.push({ pin: token.text, direction, value: '', network, at: token.at })
        separator = this.lookahead
      } else {
        pins.push({ pin: token.text, direction, value: this.scanner.value().text, at: token.at })
        separator = this.scanner.next()
      }
      if (separator.text === ')') break
      if (separator.text !== ',')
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
