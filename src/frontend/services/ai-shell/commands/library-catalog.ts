import type { SystemLibrary, SystemLibraryPou } from '../../../../middleware/shared/ports/library-types'
import type { OpenPLCStore } from '../../../store'
import type { CommandOutput } from './test-command'

/** The usage line of every read-only `openplc library` form. */
export const LIBRARY_QUERY_HELP = {
  list: 'openplc library list',
  blocks: 'openplc library blocks <library> (its categories with the number of blocks in each, or its block names)',
  category:
    'openplc library blocks <library> <category> (the block names of a category such as Engineering/control; quote one with a space or &)',
  search:
    'openplc library search <word> [<word> ...] [--library <name>] [--category <path>] [--names] (every block whose name or description has every word)',
  show: 'openplc library show <Block> [<Block> ...] (library, category, full description and declaration)',
  source:
    'openplc library source <Block> (the source of the block, when its library ships it; also a block the source defines but the library does not list)',
  types: 'openplc library types <library> [<Type>] (the structures and enumerations the library declares)',
} as const

const KEYWORDS: Record<string, [string, string]> = {
  function: ['FUNCTION', 'END_FUNCTION'],
  'function-block': ['FUNCTION_BLOCK', 'END_FUNCTION_BLOCK'],
  program: ['PROGRAM', 'END_PROGRAM'],
}

const SECTION: Record<string, string> = {
  input: 'VAR_INPUT',
  output: 'VAR_OUTPUT',
  inOut: 'VAR_IN_OUT',
  local: 'VAR',
}

/** The declaration of a library POU, without its body. */
export function librarySignature(pou: SystemLibraryPou): string {
  const [open, close] = KEYWORDS[pou.type] ?? ['FUNCTION_BLOCK', 'END_FUNCTION_BLOCK']
  const lines: string[] = []
  if (pou.documentation.trim()) lines.push(`(* ${pou.documentation.trim().replace(/\*\)/g, '* )')} *)`)
  const returned = pou.variables.find((v) => v.class === 'output' && v.name === 'OUT' && pou.type === 'function')
  lines.push(
    pou.type === 'function' && returned ? `${open} ${pou.name} : ${returned.type.value}` : `${open} ${pou.name}`,
  )
  for (const [variableClass, keyword] of Object.entries(SECTION)) {
    const variables = pou.variables.filter((v) => v.class === variableClass && v !== returned)
    if (variables.length === 0) continue
    lines.push(`  ${keyword}`)
    for (const variable of variables) lines.push(`    ${variable.name} : ${variable.type.value};`)
    lines.push('  END_VAR')
  }
  lines.push(close, '')
  return lines.join('\n')
}

/** The structures and enumerations a library declares, as IEC type declarations. */
export function libraryTypesText(library: Pick<SystemLibrary, 'structs' | 'enums'>): string {
  const blocks: string[] = []
  for (const struct of library.structs ?? []) {
    blocks.push(
      [
        `TYPE ${struct.name} :`,
        '  STRUCT',
        ...struct.fields.map((field) => `    ${field.name} : ${field.type.value};`),
        '  END_STRUCT',
        'END_TYPE',
      ].join('\n'),
    )
  }
  for (const enumeration of library.enums ?? []) {
    const members = enumeration.members.map((member) => `${member.name} := ${member.value}`).join(', ')
    blocks.push(`TYPE ${enumeration.name} : (${members});\nEND_TYPE`)
  }
  return blocks.length === 0 ? '' : `${blocks.join('\n\n')}\n`
}

/** The installed libraries, split by what the open project does with them. */
export function libraryStatus(store: OpenPLCStore) {
  const state = store.getState()
  const bundled = new Set(state.bundledLibraryNames)
  const listed = new Set((state.project.data.libraries ?? []).map((ref) => ref.name))
  const installed = state.libraries.system
  return {
    bundled: installed.filter((library) => bundled.has(library.name)),
    added: installed.filter((library) => !bundled.has(library.name) && listed.has(library.name)),
    available: installed.filter((library) => !bundled.has(library.name) && !listed.has(library.name)),
    missing: [...listed].filter((name) => !installed.some((library) => library.name === name)),
  }
}

interface CatalogLibrary {
  library: SystemLibrary
  /** False for a library that is installed but not added to the project. */
  usable: boolean
}

interface CatalogBlock extends CatalogLibrary {
  pou: SystemLibraryPou
  /** The segments of the block's category path; empty at the library root. */
  category: string[]
}

const ok = (stdout: string): CommandOutput => ({ stdout, stderr: '', exitCode: 0 })
const refusal = (reason: string, stdout = ''): CommandOutput => ({
  stdout,
  stderr: `openplc: ${reason}\n`,
  exitCode: 1,
})
const usageError = (...lines: string[]): CommandOutput => ({
  stdout: '',
  stderr: `usage: ${lines.join('\n  ')}\n`,
  exitCode: 2,
})

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()
const collapse = (text: string): string => text.replace(/\s+/g, ' ').trim()
const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`
const kindTag = (pou: SystemLibraryPou): string => (pou.type === 'function' ? '(F)' : '(FB)')
const addHint = (name: string): string => `not added: openplc library add ${name}`

const segmentsOf = (category: string | undefined): string[] =>
  (category ?? '')
    .split('/')
    .map((segment) => collapse(segment))
    .filter((segment) => segment !== '')

function catalogLibraries(store: OpenPLCStore): CatalogLibrary[] {
  const status = libraryStatus(store)
  return [
    ...[...status.bundled, ...status.added].map((library) => ({ library, usable: true })),
    ...status.available.map((library) => ({ library, usable: false })),
  ]
}

const blocksOf = (entry: CatalogLibrary): CatalogBlock[] =>
  entry.library.pous.map((pou) => ({ ...entry, pou, category: segmentsOf(pou.category) }))

const catalogBlocks = (store: OpenPLCStore): CatalogBlock[] => catalogLibraries(store).flatMap(blocksOf)

/** The library with that name, or the refusal naming the installed ones. */
function findLibrary(store: OpenPLCStore, name: string): CatalogLibrary | CommandOutput {
  const libraries = catalogLibraries(store)
  const found = libraries.find((entry) => same(entry.library.name, name))
  if (found) return found
  const names = libraries.map((entry) => entry.library.name).join(', ') || 'none'
  return refusal(`no installed library '${name}'; installed: ${names}`)
}

const isOutput = (value: CatalogLibrary | CommandOutput): value is CommandOutput => 'exitCode' in value

const groupTitle = (block: CatalogBlock): string => [block.library.name, ...block.category].join(' / ')

/** The blocks in groups of one library and category, in catalog order. */
function grouped(blocks: readonly CatalogBlock[]): Array<{ title: string; usable: boolean; blocks: CatalogBlock[] }> {
  const groups = new Map<string, { title: string; usable: boolean; blocks: CatalogBlock[] }>()
  for (const block of blocks) {
    const title = groupTitle(block)
    const group = groups.get(title) ?? { title, usable: block.usable, blocks: [] }
    group.blocks.push(block)
    groups.set(title, group)
  }
  return [...groups.values()]
}

const groupHeading = (group: { title: string; usable: boolean; blocks: CatalogBlock[] }): string =>
  group.usable ? group.title : `${group.title} (${addHint(group.blocks[0].library.name)})`

/** Answers `openplc library list`. */
function listLibraries(store: OpenPLCStore): CommandOutput {
  const status = libraryStatus(store)
  const row = (library: SystemLibrary): string => `  ${library.name} ${library.version} (${library.pous.length} blocks)`
  const section = (title: string, rows: string[]): string[] => [title, ...(rows.length > 0 ? rows : ['  none'])]
  return ok(
    [
      ...section('Always on (pre-installed):', status.bundled.map(row)),
      ...section('Added to this project:', status.added.map(row)),
      ...section('Installed, not added (openplc library add <name>):', status.available.map(row)),
      ...section(
        'Listed by the project but not installed on this computer:',
        status.missing.map((name) => `  ${name}`),
      ),
      'Explore: openplc library blocks <library>, openplc library search <words>, openplc library show <Block>',
      '',
    ].join('\n'),
  )
}

interface CategoryNode {
  /** The path as the library writes it, such as `Engineering/control`. */
  path: string
  depth: number
  name: string
  /** Blocks in this category and its sub-categories. */
  total: number
}

/** Every category of the library, parents before children, in the order the library gives them. */
function categoryNodes(blocks: readonly CatalogBlock[]): CategoryNode[] {
  const nodes = new Map<string, CategoryNode>()
  const children = new Map<string, string[]>()
  for (const block of blocks) {
    for (let depth = 1; depth <= block.category.length; depth++) {
      const path = block.category.slice(0, depth).join('/')
      const node = nodes.get(path)
      if (node) {
        node.total++
        continue
      }
      nodes.set(path, { path, depth, name: block.category[depth - 1], total: 1 })
      const parent = block.category.slice(0, depth - 1).join('/')
      children.set(parent, [...(children.get(parent) ?? []), path])
    }
  }
  const ordered: CategoryNode[] = []
  const visit = (parent: string): void => {
    for (const path of children.get(parent) ?? []) {
      const node = nodes.get(path)
      if (node) ordered.push(node)
      visit(path)
    }
  }
  visit('')
  return ordered
}

const nameRows = (blocks: readonly CatalogBlock[]): string[] =>
  blocks.map((block) => `  ${block.pou.name} ${kindTag(block.pou)}`)

function listBlocks(store: OpenPLCStore, args: readonly string[]): CommandOutput {
  const [libraryName, ...categoryWords] = args
  if (libraryName === undefined || args.some((arg) => arg.startsWith('--'))) {
    return usageError(LIBRARY_QUERY_HELP.blocks, LIBRARY_QUERY_HELP.category)
  }
  const entry = findLibrary(store, libraryName)
  if (isOutput(entry)) return entry
  const name = entry.library.name
  const blocks = blocksOf(entry)
  const nodes = categoryNodes(blocks)
  const note = entry.usable ? '' : ` (${addHint(name)})`
  if (categoryWords.length === 0) {
    if (nodes.length === 0) {
      return ok([`${name}: ${plural(blocks.length, 'block', 'blocks')}${note}`, ...nameRows(blocks), ''].join('\n'))
    }
    const top = nodes.filter((node) => node.depth === 1).length
    const loose = blocks.filter((block) => block.category.length === 0).length
    return ok(
      [
        `${name}: ${plural(blocks.length, 'block', 'blocks')} in ${plural(top, 'category', 'categories')}${note}`,
        ...nodes.map((node) => `${'  '.repeat(node.depth)}${node.name} (${node.total})`),
        ...(loose > 0 ? [`  (no category) (${loose})`] : []),
        `Blocks of one: openplc library blocks ${name} <category> (path with /, quoted when it has a space or &)`,
        '',
      ].join('\n'),
    )
  }
  const wanted = segmentsOf(categoryWords.join(' ')).join('/').toLowerCase()
  const exact = nodes.find((node) => node.path.toLowerCase() === wanted)
  const leading = nodes.filter((node) => node.path.toLowerCase().startsWith(wanted))
  const outermost = leading.filter(
    (node) => !leading.some((other) => other !== node && node.path.startsWith(`${other.path}/`)),
  )
  const chosen = exact ?? (wanted !== '' && outermost.length === 1 ? outermost[0] : undefined)
  if (!chosen) {
    const shown = categoryWords.join(' ')
    if (nodes.length === 0) return refusal(`${name} has no categories; its blocks: openplc library blocks ${name}`)
    if (wanted !== '' && outermost.length > 1) {
      return refusal(
        `'${shown}' is the start of several categories of ${name}: ${outermost.map((node) => node.path).join(', ')}`,
      )
    }
    return refusal(`${name} has no category '${shown}'; categories: ${nodes.map((node) => node.path).join(', ')}`)
  }
  const prefix = `${chosen.path.toLowerCase()}/`
  const inside = blocks.filter((block) => {
    const path = block.category.join('/').toLowerCase()
    return path === chosen.path.toLowerCase() || path.startsWith(prefix)
  })
  const lines: string[] = []
  for (const group of grouped(inside)) {
    lines.push(`${group.title} (${group.blocks.length})${note}:`, ...nameRows(group.blocks))
  }
  return ok(`${lines.join('\n')}\n`)
}

interface SearchOptions {
  words: string[]
  library?: string
  category?: string
  names: boolean
}

/** The search arguments, or undefined when they are not a valid search. */
function parseSearch(args: readonly string[]): SearchOptions | undefined {
  const options: SearchOptions = { words: [], names: false }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (!arg.startsWith('--')) {
      const word = collapse(arg)
      if (word !== '') options.words.push(word)
      continue
    }
    if (arg === '--names') {
      options.names = true
      continue
    }
    const equals = arg.indexOf('=')
    const key = equals >= 0 ? arg.slice(2, equals) : arg.slice(2)
    if (key !== 'library' && key !== 'category') return undefined
    const value = equals >= 0 ? arg.slice(equals + 1) : args[++index]
    if (value === undefined || value.trim() === '' || value.startsWith('--')) return undefined
    options[key] = value
  }
  return options.words.length === 0 ? undefined : options
}

const EXCERPT_WORDS = 6

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Where `word` first occurs in `text`, ignoring case; -1 when it does not. */
const indexOfWord = (text: string, word: string): number => new RegExp(escapeRegExp(word), 'i').exec(text)?.index ?? -1

/** The words around `text[at .. at + length]` on one line, with an ellipsis on each side that was cut. */
function excerpt(text: string, at: number, length: number): string {
  const tokens = text.split(' ')
  const starts: number[] = []
  let offset = 0
  for (const token of tokens) {
    starts.push(offset)
    offset += token.length + 1
  }
  const tokenAt = (position: number): number => {
    let found = 0
    for (let index = 0; index < starts.length; index++) if (starts[index] <= position) found = index
    return found
  }
  const first = Math.max(0, tokenAt(at) - EXCERPT_WORDS)
  const last = Math.min(tokens.length - 1, tokenAt(at + Math.max(length, 1) - 1) + EXCERPT_WORDS)
  const cut = tokens.slice(first, last + 1).join(' ')
  return `${first > 0 ? '…' : ''}${cut}${last < tokens.length - 1 ? '…' : ''}`
}

interface SearchHit {
  block: CatalogBlock
  /** The excerpt of the description; undefined when every word is in the name. */
  excerpt?: string
}

function matchBlock(block: CatalogBlock, words: readonly string[]): SearchHit | undefined {
  const description = collapse(block.pou.documentation)
  let inDescription: { at: number; length: number } | undefined
  for (const word of words) {
    const at = indexOfWord(description, word)
    if (at >= 0) {
      inDescription ??= { at, length: word.length }
      continue
    }
    if (indexOfWord(block.pou.name, word) < 0) return undefined
  }
  if (words.every((word) => indexOfWord(block.pou.name, word) >= 0)) return { block }
  return inDescription ? { block, excerpt: excerpt(description, inDescription.at, inDescription.length) } : undefined
}

function searchSection(title: string, hits: readonly SearchHit[], names: boolean): string[] {
  if (hits.length === 0) return []
  const byBlock = new Map(hits.map((hit) => [hit.block, hit]))
  const lines = ['', `${title} (${hits.length}):`]
  for (const group of grouped(hits.map((hit) => hit.block))) {
    lines.push(`  ${groupHeading(group)}`)
    const labels = group.blocks.map((block) => `${block.pou.name} ${kindTag(block.pou)}`)
    const width = Math.max(...labels.map((label) => label.length))
    group.blocks.forEach((block, index) => {
      const text = names ? undefined : byBlock.get(block)?.excerpt
      lines.push(text === undefined ? `    ${labels[index]}` : `    ${labels[index].padEnd(width)} ${text}`)
    })
  }
  return lines
}

function searchBlocks(store: OpenPLCStore, args: readonly string[]): CommandOutput {
  const options = parseSearch(args)
  if (!options) return usageError(LIBRARY_QUERY_HELP.search)
  let libraries = catalogLibraries(store)
  if (options.library !== undefined) {
    const entry = findLibrary(store, options.library)
    if (isOutput(entry)) return entry
    libraries = [entry]
  }
  let blocks = libraries.flatMap(blocksOf)
  if (options.category !== undefined) {
    const wanted = segmentsOf(options.category).join('/').toLowerCase()
    blocks = blocks.filter((block) => block.category.join('/').toLowerCase().startsWith(wanted))
    if (blocks.length === 0) {
      return refusal(
        `no category starts with '${options.category}'; the categories of a library: openplc library blocks <library>`,
      )
    }
  }
  const hits = blocks.flatMap((block) => matchBlock(block, options.words) ?? [])
  const scope = [
    options.library === undefined ? '' : ` in library ${libraries[0].library.name}`,
    options.category === undefined ? '' : ` in category ${options.category}`,
  ].join('')
  if (hits.length === 0) {
    const all = options.words.length > 1 ? 'every one of ' : ''
    return ok(
      [
        `0 matches: no block${scope} has ${all}'${options.words.join("', '")}' in its name or description.`,
        'Try fewer or other words: one word for what the block does, or a synonym.',
        '',
      ].join('\n'),
    )
  }
  const byName = hits.filter((hit) => hit.excerpt === undefined)
  const byDescription = hits.filter((hit) => hit.excerpt !== undefined)
  const total = `${plural(hits.length, 'match', 'matches')} (${byName.length} by name, ${byDescription.length} by description)`
  return ok(
    [
      total,
      ...searchSection('By name', byName, options.names),
      ...searchSection('By description', byDescription, options.names),
      '',
      total,
      '',
    ].join('\n'),
  )
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++) {
      current.push(Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)))
    }
    previous = current
  }
  return previous[b.length]
}

const MAX_SUGGESTIONS = 8

/** The block names closest to `name`, nearest first. */
function nearNames(blocks: readonly CatalogBlock[], name: string): string[] {
  const wanted = name.toLowerCase()
  const scored: Array<{ label: string; score: number }> = []
  for (const block of blocks) {
    const candidate = block.pou.name.toLowerCase()
    const distance = editDistance(wanted, candidate)
    const contains = wanted.length >= 3 && (candidate.includes(wanted) || candidate.includes(wanted.replace(/_/g, '')))
    const contained = candidate.length >= 3 && candidate.length * 2 >= wanted.length && wanted.includes(candidate)
    if (distance > Math.max(1, Math.floor(wanted.length / 3)) && !contains && !contained) continue
    scored.push({ label: `${block.pou.name} (${block.library.name})`, score: distance })
  }
  return scored
    .sort((a, b) => a.score - b.score)
    .slice(0, MAX_SUGGESTIONS)
    .map((each) => each.label)
}

/** The library and name of every unlisted definition of `name` in the sources of the installed libraries. */
function unlistedDefinitions(store: OpenPLCStore, name: string): SourceDefinition[] {
  const sources = store.getState().librarySources
  return catalogLibraries(store).flatMap((entry) =>
    (sources[entry.library.name] ?? []).flatMap((file) =>
      definitionsIn(entry.library.name, file.fileName, file.source, name),
    ),
  )
}

function unknownBlock(
  blocks: readonly CatalogBlock[],
  name: string,
  defined: readonly SourceDefinition[] = [],
): string {
  const libraries = [...new Set(defined.map((definition) => definition.library))]
  if (libraries.length > 0) {
    const shown = defined[0].name
    return `no library lists a block named '${shown}', but the source of ${libraries.length === 1 ? 'library' : 'libraries'} ${libraries.join(', ')} defines it; read it: openplc library source ${shown}`
  }
  const near = nearNames(blocks, name)
  const hint = 'find a block by what it does: openplc library search <words>'
  return near.length === 0
    ? `no library block named '${name}'; ${hint}`
    : `no library block named '${name}'; close names: ${near.join(', ')}; ${hint}`
}

/** Every listed block called `name`, whatever its casing, in catalog order. */
const findBlocks = (blocks: readonly CatalogBlock[], name: string): CatalogBlock[] =>
  blocks.filter((block) => same(block.pou.name, name))

const sameNameNote = (matches: readonly CatalogBlock[]): string =>
  `${matches[0].pou.name} is in ${matches.length} libraries (${matches.map((block) => block.library.name).join(', ')}); each follows under its library.`

function describeBlock(block: CatalogBlock): string {
  const { pou, library } = block
  const documentation = pou.documentation.trim()
  return [
    `${pou.name} (${pou.type === 'function' ? 'function' : 'function block'})`,
    `Library: ${library.name}`,
    ...(block.category.length > 0 ? [`Category: ${block.category.join('/')}`] : []),
    ...(block.usable
      ? []
      : [`Not callable yet: the library is installed but not added (openplc library add ${library.name})`]),
    ...(documentation === '' ? ['Description: none'] : ['Description:', documentation]),
    'Declaration:',
    librarySignature({ ...pou, documentation: '' }),
  ].join('\n')
}

function showBlocks(store: OpenPLCStore, args: readonly string[]): CommandOutput {
  if (args.length === 0 || args.some((arg) => arg.startsWith('--'))) return usageError(LIBRARY_QUERY_HELP.show)
  const blocks = catalogBlocks(store)
  const shown: string[] = []
  const problems: string[] = []
  for (const name of args) {
    const matches = findBlocks(blocks, name)
    if (matches.length === 0) problems.push(unknownBlock(blocks, name, unlistedDefinitions(store, name)))
    else if (matches.length === 1) shown.push(describeBlock(matches[0]))
    else {
      shown.push(
        [
          sameNameNote(matches),
          ...matches.map((block) => `From library ${block.library.name}:\n${describeBlock(block)}`),
        ].join('\n'),
      )
    }
  }
  return {
    stdout: shown.join('\n'),
    stderr: problems.map((problem) => `openplc: ${problem}\n`).join(''),
    exitCode: problems.length > 0 ? 1 : 0,
  }
}

interface SourceDefinition {
  library: string
  fileName: string
  keyword: string
  name: string
  text: string
}

/** The end of the C string or comment of an external pragma that starts at `at`; `at` when none does. */
function pragmaSkip(text: string, at: number): number {
  const char = text[at]
  if (char === '"' || char === "'") {
    let index = at + 1
    while (index < text.length && text[index] !== char) index += text[index] === '\\' ? 2 : 1
    return Math.min(index + 1, text.length)
  }
  if (text.startsWith('//', at)) {
    const newline = text.indexOf('\n', at)
    return newline < 0 ? text.length : newline
  }
  if (text.startsWith('/*', at)) {
    const close = text.indexOf('*/', at + 2)
    return close < 0 ? text.length : close + 2
  }
  return at
}

/** The end of the comment, pragma or string literal that starts at `at`; `at` when none does. `(* *)` comments nest. */
function nonCodeEnd(text: string, at: number): number {
  if (text.startsWith('//', at)) {
    let index = at
    while (index < text.length && text[index] !== '\n' && text[index] !== '\r') index++
    return index
  }
  if (text.startsWith('(*', at)) {
    let depth = 0
    let index = at
    while (index < text.length) {
      if (text.startsWith('(*', index)) {
        depth++
        index += 2
      } else if (text.startsWith('*)', index)) {
        index += 2
        if (--depth === 0) return index
      } else index++
    }
    return text.length
  }
  const char = text[at]
  if (char === "'" || char === '"') {
    let index = at + 1
    while (index < text.length && text[index] !== char && text[index] !== '\n') index += text[index] === '$' ? 2 : 1
    return text[index] === char ? index + 1 : Math.min(index, text.length)
  }
  if (char === '{') {
    let depth = 0
    let index = at
    while (index < text.length) {
      const skipped = pragmaSkip(text, index)
      if (skipped > index) {
        index = skipped
        continue
      }
      if (text[index] === '{') depth++
      else if (text[index] === '}' && --depth === 0) return index + 1
      index++
    }
    return text.length
  }
  return at
}

/** `source` with every comment, pragma and string literal blanked to spaces; line breaks stay, so lines match. */
export function codeOnly(source: string): string {
  const parts: string[] = []
  let copied = 0
  let index = 0
  while (index < source.length) {
    const end = nonCodeEnd(source, index)
    if (end === index) {
      index++
      continue
    }
    parts.push(source.slice(copied, index), source.slice(index, end).replace(/[^\r\n]/g, ' '))
    copied = end
    index = end
  }
  parts.push(source.slice(copied))
  return parts.join('')
}

const HEADER_MODIFIERS = '(?:\\s+(?:ABSTRACT|FINAL|PUBLIC|INTERNAL))*'
const ANY_HEADER = /^\s*(FUNCTION_BLOCK|FUNCTION|INTERFACE|PROGRAM|TYPE|CLASS|CONFIGURATION)(?![A-Za-z0-9_])/i

/**
 * The first line of the comments and pragmas directly above line `header`. Blank lines are crossed only when a comment
 * or pragma lies above them, and never code; the result starts at a comment or pragma line, or at `header`.
 */
function leadingStart(lines: readonly string[], code: readonly string[], header: number): number {
  let start = header
  for (let above = header - 1; above >= 0 && code[above].trim() === ''; above--) {
    if (lines[above].trim() !== '') start = above
  }
  return start
}

/**
 * Every definition of a block, function or interface called `name`, whatever its casing, in one source file: from the
 * comments and pragmas above its header to its own END_ keyword. Headers, END_ keywords and text inside comments,
 * pragmas and strings do not count. Without its END_ keyword a definition ends before the next header.
 */
function definitionsIn(library: string, fileName: string, source: string, name: string): SourceDefinition[] {
  if (!source.toLowerCase().includes(name.toLowerCase())) return []
  const text = source.replace(/^\uFEFF/, '')
  const lines = text.split(/\r?\n/)
  const code = codeOnly(text).split(/\r?\n/)
  const header = new RegExp(
    `^\\s*(FUNCTION_BLOCK|FUNCTION|INTERFACE)${HEADER_MODIFIERS}\\s+(${escapeRegExp(name)})(?![A-Za-z0-9_])`,
    'i',
  )
  const found: SourceDefinition[] = []
  for (let index = 0; index < code.length; index++) {
    const match = header.exec(code[index])
    if (!match) continue
    const keyword = match[1].toUpperCase()
    const closing = new RegExp(`(^|[^A-Za-z0-9_])END_${keyword}(?![A-Za-z0-9_])`, 'i')
    let end = index
    while (end < code.length - 1 && !closing.test(code[end]) && !ANY_HEADER.test(code[end + 1])) end++
    while (end > index && lines[end].trim() === '') end--
    const definition = lines.slice(leadingStart(lines, code, index), end + 1).join('\n')
    found.push({ library, fileName, keyword, name: match[2], text: definition.trimEnd() })
    index = end
  }
  return found
}

/** The definitions to print: those of the wanted kind and exact name when any are, the others otherwise. */
function preferred(definitions: SourceDefinition[], name: string, keyword?: string): SourceDefinition[] {
  const ofKind = definitions.filter((definition) => definition.keyword === keyword)
  const candidates = ofKind.length > 0 ? ofKind : definitions
  const exact = candidates.filter((definition) => definition.name === name)
  return exact.length > 0 ? exact : candidates
}

const definitionsText = (definitions: readonly SourceDefinition[]): string =>
  definitions
    .map((definition, index) => {
      const position = definitions.length > 1 ? ` (definition ${index + 1} of ${definitions.length})` : ''
      return `Library ${definition.library}, file ${definition.fileName}${position}:\n${definition.text}\n`
    })
    .join('\n')

/** The definitions of a listed block in its own library's sources, or why there are none. */
function blockSource(store: OpenPLCStore, block: CatalogBlock): { text: string } | { problem: string } {
  const library = block.library.name
  const files = store.getState().librarySources[library] ?? []
  if (files.length === 0) {
    return {
      problem: `library ${library} ships no source; the pins and description of ${block.pou.name}: openplc library show ${block.pou.name}`,
    }
  }
  const keyword = block.pou.type === 'function' ? 'FUNCTION' : 'FUNCTION_BLOCK'
  const definitions = preferred(
    files.flatMap((file) => definitionsIn(library, file.fileName, file.source, block.pou.name)),
    block.pou.name,
    keyword,
  )
  if (definitions.length === 0) {
    return {
      problem: `the ${plural(files.length, 'source file', 'source files')} of library ${library} do not define ${block.pou.name} as a FUNCTION or FUNCTION_BLOCK`,
    }
  }
  return { text: definitionsText(definitions) }
}

function showSource(store: OpenPLCStore, args: readonly string[]): CommandOutput {
  const [name] = args
  if (name === undefined || args.length !== 1 || name.startsWith('--')) return usageError(LIBRARY_QUERY_HELP.source)
  const blocks = catalogBlocks(store)
  const matches = findBlocks(blocks, name)
  if (matches.length === 0) {
    const unlisted = preferred(unlistedDefinitions(store, name), name)
    return unlisted.length > 0 ? ok(definitionsText(unlisted)) : refusal(unknownBlock(blocks, name))
  }
  const sections = matches.map((block) => blockSource(store, block))
  const texts = sections.flatMap((section) => ('text' in section ? [section.text] : []))
  const problems = sections.flatMap((section) => ('problem' in section ? [section.problem] : []))
  if (texts.length === 0) return refusal(problems.join('\nopenplc: '))
  if (matches.length === 1) return ok(texts[0])
  const parts = sections.map((section) => ('text' in section ? section.text : `${section.problem}\n`))
  return ok([sameNameNote(matches), ...parts].join('\n'))
}

function showTypes(store: OpenPLCStore, args: readonly string[]): CommandOutput {
  const [libraryName, typeName] = args
  if (libraryName === undefined || args.length > 2 || args.some((arg) => arg.startsWith('--'))) {
    return usageError(LIBRARY_QUERY_HELP.types)
  }
  const entry = findLibrary(store, libraryName)
  if (isOutput(entry)) return entry
  const { library } = entry
  const structs = library.structs ?? []
  const enums = library.enums ?? []
  if (typeName === undefined) {
    const text = libraryTypesText(library)
    return ok(text === '' ? `${library.name} declares no structures or enumerations\n` : text)
  }
  const text = libraryTypesText({
    structs: structs.filter((struct) => same(struct.name, typeName)),
    enums: enums.filter((enumeration) => same(enumeration.name, typeName)),
  })
  if (text !== '') return ok(text)
  const names = [...structs, ...enums].map((type) => type.name).join(', ') || 'none'
  return refusal(`${library.name} declares no type '${typeName}'; its types: ${names}`)
}

const QUERIES: Record<string, ((store: OpenPLCStore, args: readonly string[]) => CommandOutput) | undefined> = {
  list: listLibraries,
  blocks: listBlocks,
  search: searchBlocks,
  show: showBlocks,
  source: showSource,
  types: showTypes,
}

/** The read-only verbs of `openplc library`. */
export const LIBRARY_QUERY_VERBS: readonly string[] = Object.keys(QUERIES)

/** Runs a read-only `openplc library` verb; undefined when the verb is not one. */
export function runLibraryQuery(store: OpenPLCStore, verb: string, args: readonly string[]): CommandOutput | undefined {
  return QUERIES[verb]?.(store, args)
}
