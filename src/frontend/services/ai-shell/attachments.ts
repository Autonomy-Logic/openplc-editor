import JSZip from 'jszip'

import type { AgentAttachment } from '../../../middleware/shared/ports/agent-turn-runner'
import { ATTACHMENTS_ROOT } from './project-fs'

export const MAX_ATTACHMENTS = 5
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
/** The most pictures taken out of the documents of one message. */
export const MAX_PICTURES = 20
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const MAX_TEXT_CHARS = 400_000
const MAX_SHEETS = 20
const MAX_REPEATED_CELLS = 64

/** The file name extensions a user may attach. */
export const ATTACHMENT_EXTENSIONS = [
  'pdf',
  'docx',
  'xlsx',
  'pptx',
  'odt',
  'ods',
  'odp',
  'csv',
  'txt',
  'jpeg',
  'jpg',
  'png',
] as const

/** A file the user picked, read into memory. */
export interface PickedFile {
  name: string
  bytes: Uint8Array
}

/** A text file for the agent's shell. */
export interface ShellFile {
  path: string
  content: string
}

/** What the attached files become: text files in the shell, files the model reads itself, and what was left out. */
export interface PreparedAttachments {
  shellFiles: ShellFile[]
  modelFiles: AgentAttachment[]
  /** One line per attachment for the prompt: where it is and what it came from. */
  notes: string[]
  /** Why a file was not attached; shown to the user. */
  refused: string[]
}

/** A picture stored inside a document. */
interface Picture {
  name: string
  bytes: Uint8Array
}

/** What was read out of an office document. */
interface OfficeContent {
  /** The text parts: `suffix` and `extension` make each one's file name from the document's. */
  texts: { suffix: string; extension: 'txt' | 'csv'; content: string }[]
  pictures: Picture[]
  /** Where pictures sit, when the text cannot carry a marker for them. */
  placed: string[]
  /** What the document holds that the text and the pictures do not carry. */
  missing: string[]
}

const extensionOf = (name: string): string => /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? ''

const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

const withoutExtension = (name: string): string => name.replace(/\.[a-z0-9]+$/i, '')

/** A file name safe as one path segment; unique among `taken`. */
function safeName(name: string, taken: Set<string>): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '') || 'file'
  let candidate = cleaned
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) {
    const dot = cleaned.lastIndexOf('.')
    candidate = dot > 0 ? `${cleaned.slice(0, dot)}_${n}${cleaned.slice(dot)}` : `${cleaned}_${n}`
  }
  taken.add(candidate.toLowerCase())
  return candidate
}

const clip = (text: string): string =>
  text.length > MAX_TEXT_CHARS
    ? `${text.slice(0, MAX_TEXT_CHARS)}\n[cut: the file has ${text.length} characters]\n`
    : text

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  const step = 0x8000
  for (let at = 0; at < bytes.length; at += step) {
    binary += String.fromCharCode(...bytes.subarray(at, at + step))
  }
  return btoa(binary)
}

function decodeText(bytes: Uint8Array): string {
  const text = new TextDecoder('utf-8').decode(bytes)
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

const unescapeXml = (text: string): string =>
  text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code.startsWith('#x') || code.startsWith('#X')) return String.fromCodePoint(parseInt(code.slice(2), 16))
    if (code.startsWith('#')) return String.fromCodePoint(parseInt(code.slice(1), 10))
    return ENTITIES[code.toLowerCase()] ?? whole
  })

const attribute = (tag: string, name: string): string | undefined => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1]

const marker = (picture: string): string => `[picture: ${picture}]`

const tidy = (lines: readonly string[]): string =>
  `${lines
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()}\n`

const csvCell = (value: string): string => (/[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value)

function csvOf(rows: readonly string[][]): string {
  const lines = rows.map((row) => {
    let end = row.length
    while (end > 0 && row[end - 1] === '') end--
    return row.slice(0, end).map(csvCell).join(',')
  })
  return `${lines.join('\n').replace(/\n+$/, '')}\n`
}

/** The path a relationship target names, from the folder of the part that holds the relationship. */
function resolveTarget(partPath: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1)
  const segments = partPath.split('/').slice(0, -1)
  for (const segment of target.split('/')) {
    if (segment === '..') segments.pop()
    else if (segment !== '.' && segment !== '') segments.push(segment)
  }
  return segments.join('/')
}

/** The relationships of one part of an Office Open XML package: id to the path of the part it points at. */
async function relationsOf(zip: JSZip, partPath: string): Promise<Map<string, string>> {
  const at = partPath.lastIndexOf('/')
  const relsPath = `${partPath.slice(0, at + 1)}_rels/${partPath.slice(at + 1)}.rels`
  const xml = (await zip.file(relsPath)?.async('string')) ?? ''
  const relations = new Map<string, string>()
  for (const relation of xml.matchAll(/<Relationship\s[^>]*>/g)) {
    const id = attribute(relation[0], 'Id')
    const target = attribute(relation[0], 'Target')
    if (id !== undefined && target !== undefined && attribute(relation[0], 'TargetMode') !== 'External') {
      relations.set(id, resolveTarget(partPath, target))
    }
  }
  return relations
}

/** The files stored under `folder` in the archive, as pictures, in name order. */
async function picturesIn(zip: JSZip, folder: string): Promise<Picture[]> {
  const paths = Object.keys(zip.files)
    .filter((path) => path.startsWith(folder) && !zip.files[path].dir)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  const pictures: Picture[] = []
  for (const path of paths) {
    const entry = zip.file(path)
    if (entry) pictures.push({ name: baseName(path), bytes: await entry.async('uint8array') })
  }
  return pictures
}

const WORD_TOKEN =
  /<w:tbl>|<\/w:tbl>|<\/w:tc>|<\/w:tr>|<\/w:p>|<w:p\s*\/>|<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>|<w:cr\s*\/>|<a:blip\s[^>]*?r:embed="([^"]+)"|<v:imagedata\s[^>]*?r:id="([^"]+)"/g

/**
 * The text of a piece of WordprocessingML: one line per paragraph, a table row as its cells joined by ` | `, and a
 * marker where each picture sits. `pictureOf` names the picture a relationship id points at.
 */
function wordText(xml: string, pictureOf: (id: string) => string | undefined): string {
  const source = xml.replace(/<mc:Fallback>[\s\S]*?<\/mc:Fallback>/g, '')
  const lines: string[] = []
  let cells: string[] = []
  let line = ''
  let tables = 0
  for (const token of source.matchAll(WORD_TOKEN)) {
    const tag = token[0]
    const picture = token[2] ?? token[3]
    if (token[1] !== undefined) line += unescapeXml(token[1])
    else if (picture !== undefined) {
      const name = pictureOf(picture)
      if (name !== undefined) line += marker(name)
    } else if (tag === '<w:tbl>') tables++
    else if (tag === '</w:tbl>') {
      tables = Math.max(0, tables - 1)
      if (tables === 0) lines.push('')
    } else if (tag === '</w:tc>') {
      cells.push(line.trim())
      line = ''
    } else if (tag === '</w:tr>') {
      lines.push(cells.join(' | '))
      cells = []
    } else if (tag.startsWith('<w:tab')) line += '\t'
    else if (tag.startsWith('<w:br') || tag.startsWith('<w:cr')) line += tables > 0 ? ' ' : '\n'
    else if (tables > 0) line += ' '
    else {
      lines.push(line)
      line = ''
    }
  }
  if (line !== '') lines.push(line)
  return tidy(lines)
}

async function readDocx(zip: JSZip): Promise<OfficeContent> {
  const xml = await zip.file('word/document.xml')?.async('string')
  if (xml === undefined) throw new Error('not a Word document')
  const relations = await relationsOf(zip, 'word/document.xml')
  const body = /<w:body>([\s\S]*)<\/w:body>/.exec(xml)?.[1] ?? xml
  const content = wordText(body, (id) => {
    const target = relations.get(id)
    return target === undefined ? undefined : baseName(target)
  })
  const missing: string[] = []
  if (/<wps:wsp[\s>]|<wpg:wgp[\s>]|<v:shape[\s>]/.test(xml))
    missing.push('drawn shapes and where text boxes are placed')
  if (/<c:chart[\s>]/.test(xml)) missing.push('charts')
  if (/<dgm:relIds[\s>]/.test(xml)) missing.push('SmartArt diagrams')
  return {
    texts: [{ suffix: '', extension: 'txt', content }],
    pictures: await picturesIn(zip, 'word/media/'),
    placed: [],
    missing,
  }
}

/** The text of a Word document, with a marker where each picture sits. */
export async function docxText(bytes: Uint8Array): Promise<string> {
  return (await readDocx(await JSZip.loadAsync(bytes))).texts[0].content
}

/** The 0-based column of a cell reference such as `C7`. */
function columnOf(reference: string): number {
  let column = 0
  for (const letter of /^[A-Z]+/i.exec(reference)?.[0].toUpperCase() ?? '') {
    column = column * 26 + (letter.charCodeAt(0) - 64)
  }
  return column - 1
}

/** The letters of a 0-based column: 0 is A, 26 is AA. */
function columnName(column: number): string {
  let name = ''
  for (let n = column + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name
  return name
}

/** The text of a `<si>` or `<is>` string item: its `<t>` runs joined. */
const stringItemText = (xml: string): string =>
  [...xml.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((match) => unescapeXml(match[1])).join('')

function sheetCsv(xml: string, shared: readonly string[]): string {
  const rows: string[][] = []
  for (const row of xml.matchAll(/<row(\s[^>]*)?>([\s\S]*?)<\/row>/g)) {
    const number = Number(attribute(row[1] ?? '', 'r') ?? rows.length + 1)
    while (rows.length < number - 1) rows.push([])
    const cells: string[] = []
    for (const cell of row[2].matchAll(/<c(\s[^>]*?)?(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const tag = cell[1] ?? ''
      const inner = cell[2] ?? ''
      const type = attribute(tag, 't')
      const raw = /<v>([^<]*)<\/v>/.exec(inner)?.[1]
      let value = ''
      if (type === 's') value = shared[Number(raw)] ?? ''
      else if (type === 'inlineStr') value = stringItemText(inner)
      else if (type === 'b') value = raw === '1' ? 'TRUE' : 'FALSE'
      else if (raw !== undefined) value = unescapeXml(raw)
      const column = columnOf(attribute(tag, 'r') ?? '')
      const at = column >= 0 ? column : cells.length
      while (cells.length < at) cells.push('')
      cells[at] = value
    }
    rows.push(cells)
  }
  return csvOf(rows)
}

/** A sheet of a workbook: its cells as CSV and the pictures placed on it, each with the cell of its top left corner. */
export interface WorkbookSheet {
  name: string
  csv: string
  pictures: { name: string; cell: string }[]
}

/** The pictures a drawing part places on its sheet. */
async function drawingPictures(zip: JSZip, drawingPath: string): Promise<WorkbookSheet['pictures']> {
  const xml = (await zip.file(drawingPath)?.async('string')) ?? ''
  const relations = await relationsOf(zip, drawingPath)
  const placed: WorkbookSheet['pictures'] = []
  for (const anchor of xml.matchAll(/<xdr:(twoCellAnchor|oneCellAnchor)[\s>][\s\S]*?<\/xdr:\1>/g)) {
    const target = relations.get(/<a:blip\s[^>]*?r:embed="([^"]+)"/.exec(anchor[0])?.[1] ?? '')
    if (target === undefined) continue
    const from = /<xdr:from>([\s\S]*?)<\/xdr:from>/.exec(anchor[0])?.[1] ?? ''
    const column = Number(/<xdr:col>(\d+)<\/xdr:col>/.exec(from)?.[1] ?? 0)
    const row = Number(/<xdr:row>(\d+)<\/xdr:row>/.exec(from)?.[1] ?? 0)
    placed.push({ name: baseName(target), cell: `${columnName(column)}${row + 1}` })
  }
  return placed
}

async function readSheets(zip: JSZip): Promise<WorkbookSheet[]> {
  const workbook = await zip.file('xl/workbook.xml')?.async('string')
  if (workbook === undefined) throw new Error('not an Excel workbook')
  const relations = await relationsOf(zip, 'xl/workbook.xml')
  const sharedXml = (await zip.file('xl/sharedStrings.xml')?.async('string')) ?? ''
  const shared = [...sharedXml.matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/g)].map((item) => stringItemText(item[1] ?? ''))
  const sheets: WorkbookSheet[] = []
  for (const sheet of workbook.matchAll(/<sheet\s[^>]*>/g)) {
    if (sheets.length >= MAX_SHEETS) break
    const name = unescapeXml(attribute(sheet[0], 'name') ?? `Sheet${sheets.length + 1}`)
    const path = relations.get(attribute(sheet[0], 'r:id') ?? '') ?? `xl/worksheets/sheet${sheets.length + 1}.xml`
    const xml = await zip.file(path)?.async('string')
    if (xml === undefined) continue
    const pictures: WorkbookSheet['pictures'] = []
    const sheetRelations = await relationsOf(zip, path)
    for (const drawing of xml.matchAll(/<drawing\s[^>]*?r:id="([^"]+)"/g)) {
      const drawingPath = sheetRelations.get(drawing[1])
      if (drawingPath !== undefined) pictures.push(...(await drawingPictures(zip, drawingPath)))
    }
    sheets.push({ name, csv: sheetCsv(xml, shared), pictures })
  }
  return sheets
}

/** The sheets of an Excel workbook, in workbook order. Dates come out as Excel's serial numbers. */
export async function xlsxSheets(bytes: Uint8Array): Promise<WorkbookSheet[]> {
  return readSheets(await JSZip.loadAsync(bytes))
}

async function readXlsx(zip: JSZip): Promise<OfficeContent> {
  const sheets = await readSheets(zip)
  if (sheets.length === 0) throw new Error('the workbook has no sheets')
  const missing = ['formulas (cells hold their last values), cell colours and merged cells']
  if (Object.keys(zip.files).some((path) => /^xl\/charts\/chart[^/]*\.xml$/.test(path))) {
    missing.unshift('charts as drawn (their data is in the cells)')
  }
  return {
    texts: sheets.map((sheet) => ({ suffix: `.${sheet.name}`, extension: 'csv', content: sheet.csv })),
    pictures: await picturesIn(zip, 'xl/media/'),
    placed: sheets.flatMap((sheet) =>
      sheet.pictures.map((picture) => `${picture.name} is on sheet '${sheet.name}' at ${picture.cell}`),
    ),
    missing,
  }
}

async function readPptx(zip: JSZip): Promise<OfficeContent> {
  const presentation = await zip.file('ppt/presentation.xml')?.async('string')
  if (presentation === undefined) throw new Error('not a PowerPoint presentation')
  const relations = await relationsOf(zip, 'ppt/presentation.xml')
  const paths = [...presentation.matchAll(/<p:sldId\s[^>]*?r:id="([^"]+)"/g)]
    .map((slide) => relations.get(slide[1]))
    .filter((path): path is string => path !== undefined)
  const lines: string[] = []
  for (const [index, path] of paths.entries()) {
    const xml = (await zip.file(path)?.async('string')) ?? ''
    const slideRelations = await relationsOf(zip, path)
    lines.push(`## Slide ${index + 1}`, '')
    for (const token of xml.matchAll(/<a:p[\s>][\s\S]*?<\/a:p>|<a:blip\s[^>]*?r:embed="([^"]+)"/g)) {
      if (token[1] !== undefined) {
        const target = slideRelations.get(token[1])
        if (target !== undefined) lines.push(marker(baseName(target)))
        continue
      }
      const text = [...token[0].matchAll(/<a:t>([^<]*)<\/a:t>|<a:br\s*\/>/g)]
        .map((run) => (run[1] !== undefined ? unescapeXml(run[1]) : '\n'))
        .join('')
      if (text.trim() !== '') lines.push(text)
    }
    lines.push('')
  }
  return {
    texts: [{ suffix: '', extension: 'txt', content: tidy(lines) }],
    pictures: await picturesIn(zip, 'ppt/media/'),
    placed: [],
    missing: ['slide layout, drawn shapes and charts'],
  }
}

/** What an OpenDocument `content.xml` holds: its text in reading order, and its tables as rows of cells. */
interface OdfContent {
  lines: string[]
  tables: { name: string; rows: string[][] }[]
}

/**
 * Reads OpenDocument content. Text is one line per paragraph with a marker where each picture sits; a table row is
 * its cells joined by ` | `, and each table is also returned as rows for a spreadsheet.
 */
function readOdfContent(xml: string): OdfContent {
  const body = /<office:body>([\s\S]*)<\/office:body>/.exec(xml)?.[1] ?? xml
  const content: OdfContent = { lines: [], tables: [] }
  let line = ''
  let paragraphs = 0
  let cells: string[] | null = null
  let rows: string[][] | null = null
  let repeat = 1
  let slide = 0
  for (const token of body.matchAll(/<[^>]+>|[^<]+/g)) {
    const text = token[0]
    if (!text.startsWith('<')) {
      if (paragraphs > 0) line += unescapeXml(text)
      continue
    }
    const closing = text.startsWith('</')
    const empty = text.endsWith('/>')
    const name = /^<\/?([A-Za-z0-9:-]+)/.exec(text)?.[1] ?? ''
    if (name === 'text:p' || name === 'text:h') {
      if (!closing && !empty) {
        paragraphs++
        continue
      }
      if (closing) paragraphs = Math.max(0, paragraphs - 1)
      if (paragraphs > 0 || cells) line += ' '
      else {
        content.lines.push(line)
        line = ''
      }
    } else if (name === 'text:tab') line += '\t'
    else if (name === 'text:line-break') line += cells ? ' ' : '\n'
    else if (name === 'text:s') line += ' '.repeat(Math.min(Number(attribute(text, 'text:c') ?? 1), 32))
    else if (name === 'draw:image' && !closing) {
      const href = attribute(text, 'xlink:href')
      if (href?.startsWith('Pictures/')) {
        if (paragraphs > 0 || cells) line += marker(baseName(href))
        else content.lines.push(marker(baseName(href)))
      }
    } else if (name === 'draw:page' && !closing) {
      slide++
      content.lines.push(`## Slide ${slide}`, '')
    } else if (name === 'draw:page') content.lines.push('')
    else if (name === 'table:table' && !closing && !empty) {
      rows = []
      const table = unescapeXml(attribute(text, 'table:name') ?? `Table${content.tables.length + 1}`)
      content.tables.push({ name: table, rows })
    } else if (name === 'table:table' && closing) {
      rows = null
      content.lines.push('')
    } else if (name === 'table:table-row' && !closing && !empty) cells = []
    else if (name === 'table:table-row' && closing) {
      if (cells) {
        rows?.push(cells)
        if (cells.some((cell) => cell !== '')) content.lines.push(cells.join(' | '))
      }
      cells = null
    } else if (name === 'table:table-cell' || name === 'table:covered-table-cell') {
      if (!closing) {
        repeat = Math.min(Number(attribute(text, 'table:number-columns-repeated') ?? 1), MAX_REPEATED_CELLS)
        line = ''
      }
      if ((closing || empty) && cells) {
        for (let n = 0; n < repeat; n++) cells.push(line.trim())
        line = ''
        repeat = 1
      }
    }
  }
  if (line !== '') content.lines.push(line)
  return content
}

async function readOdf(zip: JSZip, extension: 'odt' | 'ods' | 'odp'): Promise<OfficeContent> {
  const xml = await zip.file('content.xml')?.async('string')
  if (xml === undefined) throw new Error('not an OpenDocument file')
  const content = readOdfContent(xml)
  const pictures = await picturesIn(zip, 'Pictures/')
  if (extension !== 'ods') {
    const missing = extension === 'odp' ? ['slide layout, drawn shapes and charts'] : ['drawn shapes and charts']
    return { texts: [{ suffix: '', extension: 'txt', content: tidy(content.lines) }], pictures, placed: [], missing }
  }
  const sheets = content.tables.slice(0, MAX_SHEETS)
  if (sheets.length === 0) throw new Error('the spreadsheet has no sheets')
  return {
    texts: sheets.map((sheet) => ({ suffix: `.${sheet.name}`, extension: 'csv', content: csvOf(sheet.rows) })),
    pictures,
    placed: [],
    missing: ['charts as drawn (their data is in the cells)', 'formulas, cell colours and merged cells'],
  }
}

function readOffice(zip: JSZip, extension: string): Promise<OfficeContent> {
  if (extension === 'docx') return readDocx(zip)
  if (extension === 'xlsx') return readXlsx(zip)
  if (extension === 'pptx') return readPptx(zip)
  if (extension === 'odt' || extension === 'ods' || extension === 'odp') return readOdf(zip, extension)
  throw new Error('not an office document')
}

const PICTURE_TYPES: Record<string, AgentAttachment['mediaType'] | undefined> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
}

const megabytes = (bytes: number): string => `${Math.round(bytes / (1024 * 1024))} MB`

/** The line that tells the agent what one office document became. */
function officeNote(
  paths: readonly string[],
  shown: readonly string[],
  hidden: readonly string[],
  content: OfficeContent,
) {
  const parts = [paths.length === 1 ? `its text is in ${paths[0]}` : `one CSV per sheet, ${paths.join(', ')}`]
  if (shown.length > 0) {
    parts.push(`pictures from it shown to you in this message, each under its name: ${shown.join(', ')}`)
  }
  parts.push(...content.placed)
  if (hidden.length > 0) parts.push(`pictures not shown: ${hidden.join(', ')}`)
  if (content.missing.length > 0) {
    parts.push(`not carried over: ${content.missing.join('; ')}. Ask the user for a PDF export if you need those`)
  }
  return parts.join('. ')
}

/**
 * Turns the files the user attached into what the agent can read. Text and CSV files go to the shell as they are.
 * An office document (docx, xlsx, pptx, odt, ods, odp) goes to the shell as its text, and the pictures stored in it
 * go to the model. PDFs and images go to the model. A file that cannot be used is refused by name.
 */
export async function prepareAttachments(files: readonly PickedFile[]): Promise<PreparedAttachments> {
  const prepared: PreparedAttachments = { shellFiles: [], modelFiles: [], notes: [], refused: [] }
  const taken = new Set<string>()
  let pictureCount = 0
  for (const [index, file] of files.entries()) {
    const extension = extensionOf(file.name)
    if (index >= MAX_ATTACHMENTS) {
      prepared.refused.push(`${file.name}: at most ${MAX_ATTACHMENTS} files per message`)
      continue
    }
    if (!ATTACHMENT_EXTENSIONS.some((accepted) => accepted === extension)) {
      prepared.refused.push(`${file.name}: not a supported type (${ATTACHMENT_EXTENSIONS.join(', ')})`)
      continue
    }
    const isImage = extension === 'png' || extension === 'jpg' || extension === 'jpeg'
    const limit = isImage ? MAX_IMAGE_BYTES : MAX_ATTACHMENT_BYTES
    if (file.bytes.length > limit) {
      prepared.refused.push(`${file.name}: larger than ${megabytes(limit)}`)
      continue
    }
    if (file.bytes.length === 0) {
      prepared.refused.push(`${file.name}: the file is empty`)
      continue
    }
    try {
      if (isImage) {
        const mediaType = extension === 'png' ? 'image/png' : 'image/jpeg'
        prepared.modelFiles.push({ name: file.name, mediaType, data: toBase64(file.bytes) })
        prepared.notes.push(`${file.name}: an image, shown to you in this message`)
      } else if (extension === 'pdf') {
        prepared.modelFiles.push({ name: file.name, mediaType: 'application/pdf', data: toBase64(file.bytes) })
        prepared.notes.push(`${file.name}: a PDF, given to you in this message`)
      } else if (extension === 'txt' || extension === 'csv') {
        const path = `${ATTACHMENTS_ROOT}/${safeName(file.name, taken)}`
        prepared.shellFiles.push({ path, content: clip(decodeText(file.bytes)) })
        prepared.notes.push(`${file.name}: in ${path}`)
      } else {
        const content = await readOffice(await JSZip.loadAsync(file.bytes), extension)
        const base = withoutExtension(file.name)
        const paths = content.texts.map((text) => {
          const path = `${ATTACHMENTS_ROOT}/${safeName(`${base}${text.suffix}.${text.extension}`, taken)}`
          prepared.shellFiles.push({ path, content: clip(text.content) })
          return path
        })
        const shown: string[] = []
        const hidden: string[] = []
        for (const picture of content.pictures) {
          const mediaType = PICTURE_TYPES[extensionOf(picture.name)]
          if (mediaType === undefined) hidden.push(`${picture.name} (a format that cannot be shown)`)
          else if (picture.bytes.length > MAX_IMAGE_BYTES) hidden.push(`${picture.name} (too large)`)
          else if (pictureCount >= MAX_PICTURES) hidden.push(`${picture.name} (past ${MAX_PICTURES} pictures)`)
          else {
            pictureCount++
            shown.push(picture.name)
            const name = `${file.name}: ${picture.name}`
            prepared.modelFiles.push({ name, mediaType, data: toBase64(picture.bytes) })
          }
        }
        prepared.notes.push(`${file.name}: ${officeNote(paths, shown, hidden, content)}`)
      }
    } catch (error) {
      prepared.refused.push(
        `${file.name}: could not be read (${error instanceof Error ? error.message : String(error)})`,
      )
    }
  }
  return prepared
}

/** The prompt with a section that tells the agent which files the user attached and where each one is. */
export function promptWithAttachments(prompt: string, notes: readonly string[]): string {
  if (notes.length === 0) return prompt
  return `${prompt}\n\nFiles the user attached to this message:\n${notes.map((note) => `- ${note}`).join('\n')}`
}
