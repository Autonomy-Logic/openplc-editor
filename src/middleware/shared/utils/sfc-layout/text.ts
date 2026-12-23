/**
 * Text form of an SFC chart: one element per line, in chart order, with no positions and no ids.
 *
 *   INITIAL_STEP Idle
 *   TRANSITION := StartButton;
 *   STEP Filling
 *     N InletValve
 *     D T#5s StartAgitator()
 *     P { Count := Count + 1; }
 *   ALTERNATIVE
 *     BRANCH
 *       TRANSITION TankIsFull()
 *     BRANCH
 *       TRANSITION := Fault;
 *       JUMP Idle
 *   END_ALTERNATIVE
 *
 * Action target: variable (bare name), action block (`Name()`) or inline code (`{ ... }`). Transition: inline
 * (`:= expression;`) or block (`Name()`). Text not writable bare is back-ticked.
 */
import {
  newSfcId,
  SFC_IEC_QUALIFIERS,
  SFC_MAX_BRANCH_DEPTH,
  SFC_MAX_BRANCH_LINES,
  SFC_STEP_QUALIFIERS,
  type SfcAction,
  type SfcBranch,
  type SfcChart,
  type SfcElement,
  type SfcQualifier,
  type SfcSequence,
  type SfcStep,
  slotKind,
} from './model'

export class SfcTextError extends Error {
  constructor(
    readonly reason: string,
    readonly line: number,
    readonly column: number,
  ) {
    super(`line ${line}, column ${column}: ${reason}`)
    this.name = 'SfcTextError'
  }
}

const INDENT = '  '
const BARE_NAME = /^[A-Za-z_][^\s`{}()]*$/
const BARE_TIME = /^[^\s`{}()]+$/
const WORD = /[A-Za-z_][A-Za-z0-9_]*/y
const BARE_TOKEN = /[^\s`{}()]+/y

const QUALIFIERS: readonly SfcQualifier[] = [...SFC_STEP_QUALIFIERS, ...SFC_IEC_QUALIFIERS]
const qualifierOf = (word: string): SfcQualifier | undefined =>
  QUALIFIERS.find((qualifier) => qualifier.toUpperCase() === word.toUpperCase())

/* ───────────────────────────── shared readers ───────────────────────────── */

const quote = (text: string): string =>
  `\`${text.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}\``

/** The text of the back-ticked string that opens at `start`, and the index after its closing back-tick. */
function readQuoted(source: string, start: number): { text: string; end: number } | undefined {
  let text = ''
  for (let index = start + 1; index < source.length; index++) {
    const char = source[index]
    if (char === '`') return { text, end: index + 1 }
    if (char === '\n') return undefined
    if (char !== '\\') {
      text += char
      continue
    }
    const next = source[++index]
    if (next === 'n') text += '\n'
    else if (next === 'r') text += '\r'
    else if (next === '`' || next === '\\') text += next
    else return undefined
  }
  return undefined
}

/** Index of the first `stop` from `start` outside ST strings and comments; nested braces skipped for `}`. */
function findOutsideSt(source: string, start: number, stop: ';' | '}'): number {
  let depth = 0
  for (let index = start; index < source.length; index++) {
    const char = source[index]
    if (char === "'" || char === '"') {
      index++
      while (index < source.length && source[index] !== char) index += source[index] === '$' ? 2 : 1
      if (index >= source.length) return -1
    } else if (char === '(' && source[index + 1] === '*') {
      const close = source.indexOf('*)', index + 2)
      if (close === -1) return -1
      index = close + 1
    } else if (char === '/' && source[index + 1] === '/') {
      const close = source.indexOf('\n', index)
      if (close === -1) return -1
      index = close
    } else if (stop === '}' && char === '{') {
      depth++
    } else if (char === stop) {
      if (depth === 0) return index
      depth--
    }
  }
  return -1
}

/** The expression after `:=` at `start`: back-ticked, or Structured Text up to its `;`. */
function readExpression(source: string, start: number): { text: string; end: number } | undefined {
  let index = start
  while (source[index] === ' ' || source[index] === '\t') index++
  if (source[index] === '`') {
    const quoted = readQuoted(source, index)
    if (!quoted) return undefined
    let end = quoted.end
    while (source[end] === ' ' || source[end] === '\t') end++
    return source[end] === ';' ? { text: quoted.text, end: end + 1 } : undefined
  }
  const end = findOutsideSt(source, start, ';')
  return end === -1 ? undefined : { text: source.slice(start, end).trim(), end: end + 1 }
}

/** The code of the `{ ... }` that opens at `start`; `prefix` is the indentation of the lines of a multi-line one. */
function readCode(source: string, start: number, prefix: string): { text: string; end: number } | undefined {
  let opening = start + 1
  while (source[opening] === ' ' || source[opening] === '\t') opening++
  if (source[opening] === '`') {
    const quoted = readQuoted(source, opening)
    if (!quoted) return undefined
    let closing = quoted.end
    while (source[closing] === ' ' || source[closing] === '\t') closing++
    return source[closing] === '}' ? { text: quoted.text, end: closing + 1 } : undefined
  }
  const close = findOutsideSt(source, start + 1, '}')
  if (close === -1) return undefined
  const inner = source.slice(start + 1, close)
  const end = close + 1
  if (!inner.startsWith('\n')) {
    const spaced = inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ')
    return { text: spaced ? inner.slice(1, -1) : inner.trim(), end }
  }
  const lines = inner.slice(1).split('\n')
  const last = lines.pop() ?? ''
  if (last.trim() !== '') lines.push(last.trimEnd())
  return { text: lines.map((line) => (line.startsWith(prefix) ? line.slice(prefix.length) : line)).join('\n'), end }
}

/* ───────────────────────────── chart → text ───────────────────────────── */

const nameToken = (name: string): string => (BARE_NAME.test(name) ? name : quote(name))
const timeToken = (time: string): string => (BARE_TIME.test(time) ? time : quote(time))

function expressionText(condition: string): string {
  const plain = `:= ${condition};`
  const read = condition.includes('\r') ? undefined : readExpression(plain, 2)
  return read?.text === condition && read.end === plain.length ? plain : `:= ${quote(condition)};`
}

function codeText(code: string, indent: string): string {
  const prefix = indent + INDENT
  const plain = code.includes('\n')
    ? `{\n${code
        .split('\n')
        .map((line) => (line === '' ? '' : prefix + line))
        .join('\n')}\n${indent}}`
    : code === ''
      ? '{ }'
      : `{ ${code} }`
  const read = code.includes('\r') ? undefined : readCode(plain, 0, prefix)
  return read?.text === code && read.end === plain.length ? plain : `{ ${quote(code)} }`
}

function actionLine(action: SfcAction, indent: string): string {
  const target =
    action.type === 'inline'
      ? codeText(action.text, indent)
      : action.type === 'block'
        ? `${nameToken(action.text)}()`
        : nameToken(action.text)
  const time = action.time === '' ? '' : `${timeToken(action.time)} `
  return `${indent}${action.qualifier.toUpperCase()} ${time}${target}`
}

function printSequence(sequence: SfcSequence, indent: string, lines: string[]) {
  for (const element of sequence) {
    switch (element.kind) {
      case 'step': {
        lines.push(`${indent}${element.initial ? 'INITIAL_STEP' : 'STEP'} ${nameToken(element.name)}`)
        for (const action of element.actions) lines.push(actionLine(action, indent + INDENT))
        break
      }
      case 'transition':
        lines.push(
          element.type === 'block'
            ? `${indent}TRANSITION ${nameToken(element.condition)}()`
            : `${indent}TRANSITION ${expressionText(element.condition)}`,
        )
        break
      case 'jump':
        lines.push(`${indent}JUMP ${nameToken(element.target)}`)
        break
      case 'branch': {
        const keyword = element.mode === 'parallel' ? 'PARALLEL' : 'ALTERNATIVE'
        lines.push(`${indent}${keyword}`)
        for (const line of element.lines) {
          lines.push(`${indent}${INDENT}BRANCH`)
          printSequence(line, indent + INDENT + INDENT, lines)
        }
        lines.push(`${indent}END_${keyword}`)
        break
      }
      default: {
        const exhaustive: never = element
        return exhaustive
      }
    }
  }
}

/** The chart as text. Two charts that differ only in their ids print the same text. */
export function printSfcChart(chart: SfcChart): string {
  const lines: string[] = []
  printSequence(chart.sequence, '', lines)
  return lines.join('\n')
}

/* ───────────────────────────── text → chart ───────────────────────────── */

type Item = { kind: 'code'; text: string } | { kind: 'name'; text: string; call: boolean }

class Reader {
  position = 0

  constructor(
    readonly source: string,
    /** Filled with the 1-based line each element and action starts on, by id, when given. */
    private readonly lines?: Map<string, number>,
  ) {}

  /** Records that the element or action `id` starts at `at`. */
  mark(id: string, at: number) {
    this.lines?.set(id, this.source.slice(0, at).split('\n').length)
  }

  fail(reason: string, at = this.position): never {
    const before = this.source.slice(0, at)
    const line = before.split('\n').length
    throw new SfcTextError(reason, line, at - before.lastIndexOf('\n'))
  }

  skipBlank() {
    while (/\s/.test(this.source[this.position] ?? '')) this.position++
  }

  skipSpaces() {
    while (this.source[this.position] === ' ' || this.source[this.position] === '\t') this.position++
  }

  get atLineEnd(): boolean {
    const char = this.source[this.position]
    return char === undefined || char === '\n' || char === '\r'
  }

  /** The word at the cursor, in upper case, without moving. */
  peekWord(): string {
    this.skipBlank()
    WORD.lastIndex = this.position
    return WORD.exec(this.source)?.[0].toUpperCase() ?? ''
  }

  takeWord(): string {
    const word = this.peekWord()
    this.position += word.length
    return word
  }

  /** The indentation of the line the cursor is on. */
  lineIndent(): string {
    const lineStart = this.source.lastIndexOf('\n', this.position - 1) + 1
    return /^[ \t]*/.exec(this.source.slice(lineStart))?.[0] ?? ''
  }

  item(what: string): Item {
    this.skipSpaces()
    const char = this.source[this.position]
    if (char === '{') {
      const code = readCode(this.source, this.position, this.lineIndent() + INDENT)
      if (!code) this.fail('this code block is never closed with }')
      this.position = code.end
      return { kind: 'code', text: code.text }
    }
    let text: string
    if (char === '`') {
      const quoted = readQuoted(this.source, this.position)
      if (!quoted) this.fail('this back-ticked text is never closed')
      text = quoted.text
      this.position = quoted.end
    } else {
      BARE_TOKEN.lastIndex = this.position
      const bare = BARE_TOKEN.exec(this.source)?.[0]
      if (bare === undefined) this.fail(`expected ${what}`)
      text = bare
      this.position += bare.length
    }
    const call = this.source.startsWith('()', this.position)
    if (call) this.position += 2
    return { kind: 'name', text, call }
  }

  name(what: string): string {
    const start = this.position
    const item = this.item(what)
    if (item.kind !== 'name' || item.call) this.fail(`expected ${what}`, start)
    return item.text
  }

  endOfLine() {
    this.skipSpaces()
    if (!this.atLineEnd) this.fail('unexpected text at the end of the line')
  }
}

function readAction(reader: Reader, qualifier: SfcQualifier, start: number): SfcAction {
  const first = reader.item('a variable, an action block or inline code')
  reader.skipSpaces()
  let time = ''
  let target = first
  if (!reader.atLineEnd) {
    if (first.kind !== 'name' || first.call) reader.fail('unexpected text at the end of the line')
    time = first.text
    target = reader.item('a variable, an action block or inline code')
  }
  reader.endOfLine()
  const type = target.kind === 'code' ? 'inline' : target.call ? 'block' : 'variable'
  const action: SfcAction = { id: newSfcId('action'), qualifier, time, type, text: target.text }
  reader.mark(action.id, start)
  return action
}

function readStep(reader: Reader, initial: boolean): SfcStep {
  const step: SfcStep = {
    kind: 'step',
    id: newSfcId('step'),
    name: reader.name('a step name'),
    initial,
    actions: [],
  }
  reader.endOfLine()
  for (;;) {
    const qualifier = qualifierOf(reader.peekWord())
    if (!qualifier) return step
    const start = reader.position
    reader.takeWord()
    step.actions.push(readAction(reader, qualifier, start))
  }
}

function readBranch(reader: Reader, mode: SfcBranch['mode'], depth: number): SfcBranch {
  if (depth > SFC_MAX_BRANCH_DEPTH) reader.fail(`branches are nested more than ${SFC_MAX_BRANCH_DEPTH} levels deep`)
  const end = mode === 'parallel' ? 'END_PARALLEL' : 'END_ALTERNATIVE'
  const branch: SfcBranch = { kind: 'branch', id: newSfcId('branch'), mode, lines: [] }
  reader.endOfLine()
  for (;;) {
    reader.skipBlank()
    const start = reader.position
    const word = reader.takeWord()
    if (word === end) {
      if (branch.lines.length < 2 || branch.lines.length > SFC_MAX_BRANCH_LINES)
        reader.fail(`a branch has between 2 and ${SFC_MAX_BRANCH_LINES} lines`, start)
      reader.endOfLine()
      return branch
    }
    if (word !== 'BRANCH') reader.fail(`expected BRANCH or ${end}`, start)
    reader.endOfLine()
    const lineStart = mode === 'parallel' ? 'step' : 'transition'
    const line = readSequence(reader, ['BRANCH', end], lineStart, depth)
    const last = line[line.length - 1]
    if (last && last.kind !== 'jump' && slotKind(last) !== lineStart) {
      reader.fail(`a ${mode} branch ends with a ${lineStart}`)
    }
    branch.lines.push(line)
  }
}

/** The slot each element keyword fills; steps and transitions alternate. */
const SLOT_OF_WORD: Partial<Record<string, 'step' | 'transition'>> = {
  STEP: 'step',
  INITIAL_STEP: 'step',
  PARALLEL: 'step',
  TRANSITION: 'transition',
  ALTERNATIVE: 'transition',
}

function readSequence(
  reader: Reader,
  closers: readonly string[],
  first: 'step' | 'transition' = 'step',
  depth = 0,
): SfcSequence {
  const sequence: SfcElement[] = []
  let expected = first
  for (;;) {
    reader.skipBlank()
    const start = reader.position
    const word = reader.peekWord()
    if (closers.includes(word)) return sequence
    if (start >= reader.source.length) {
      if (closers.length > 0) reader.fail(`expected ${closers.join(' or ')}`)
      return sequence
    }
    if (sequence[sequence.length - 1]?.kind === 'jump') reader.fail('nothing can follow a JUMP in its sequence', start)
    const slot = SLOT_OF_WORD[word]
    if (slot !== undefined && slot !== expected) reader.fail(`expected a ${expected} here`, start)
    if (word === 'JUMP' && expected !== 'step') reader.fail('a JUMP comes after a transition', start)
    if (slot !== undefined) expected = slot === 'step' ? 'transition' : 'step'
    reader.takeWord()
    const count = sequence.length
    switch (word) {
      case 'STEP':
      case 'INITIAL_STEP':
        sequence.push(readStep(reader, word === 'INITIAL_STEP'))
        break
      case 'JUMP':
        sequence.push({ kind: 'jump', id: newSfcId('jump'), target: reader.name('a step name') })
        reader.endOfLine()
        break
      case 'TRANSITION': {
        reader.skipSpaces()
        if (reader.source.startsWith(':=', reader.position)) {
          const expression = readExpression(reader.source, reader.position + 2)
          if (!expression) reader.fail('this condition is never closed with ;')
          reader.position = expression.end
          sequence.push({ kind: 'transition', id: newSfcId('trans'), type: 'inline', condition: expression.text })
        } else {
          const at = reader.position
          const item = reader.item('":= condition;" or a transition block')
          if (item.kind !== 'name' || !item.call) reader.fail('expected ":= condition;" or "Name()"', at)
          sequence.push({ kind: 'transition', id: newSfcId('trans'), type: 'block', condition: item.text })
        }
        reader.endOfLine()
        break
      }
      case 'ALTERNATIVE':
        sequence.push(readBranch(reader, 'alternative', depth + 1))
        break
      case 'PARALLEL':
        sequence.push(readBranch(reader, 'parallel', depth + 1))
        break
      default:
        reader.fail(
          qualifierOf(word) ? 'an action belongs right under its step' : 'expected a step, a transition or a branch',
          start,
        )
    }
    const added = sequence[count]
    if (added) reader.mark(added.id, start)
  }
}

/**
 * The chart `text` describes, with new ids. Throws `SfcTextError` with the line and column of what it refuses.
 * `lines`, when given, receives the line each element and action starts on, by id.
 */
export function parseSfcChart(text: string, lines?: Map<string, number>): SfcChart {
  return { sequence: readSequence(new Reader(text.replace(/\r\n/g, '\n'), lines), []) }
}
