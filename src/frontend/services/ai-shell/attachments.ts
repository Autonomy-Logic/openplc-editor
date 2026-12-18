import JSZip from 'jszip'

import type { AgentAttachment } from '../../../middleware/shared/ports/agent-turn-runner'
import { ATTACHMENTS_ROOT } from './project-fs'

export const MAX_ATTACHMENTS = 5
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const MAX_TEXT_CHARS = 400_000
const MAX_SHEETS = 20

/** The file name extensions a user may attach. */
export const ATTACHMENT_EXTENSIONS = ['pdf', 'docx', 'xlsx', 'csv', 'txt', 'jpeg', 'jpg', 'png'] as const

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

const extensionOf = (name: string): string => /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? ''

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

/** The text of the `<w:t>` runs, tabs and line breaks inside a piece of WordprocessingML. */
function runsText(xml: string): string {
  let text = ''
  for (const match of xml.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>|<w:cr\s*\/>/g)) {
    if (match[1] !== undefined) text += unescapeXml(match[1])
    else text += match[0].startsWith('<w:tab') ? '\t' : '\n'
  }
  return text
}

/** The text of a Word document: one line per paragraph, a table row as its cells joined by ` | `. */
export async function docxText(bytes: Uint8Array): Promise<string> {
  const zip = await JSZip.loadAsync(bytes)
  const entry = zip.file('word/document.xml')
  if (!entry) throw new Error('not a Word document')
  const xml = await entry.async('string')
  const body = /<w:body>([\s\S]*)<\/w:body>/.exec(xml)?.[1] ?? xml
  const lines: string[] = []
  for (const block of body.matchAll(/<w:tbl>[\s\S]*?<\/w:tbl>|<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>|<w:p\s*\/>/g)) {
    if (!block[0].startsWith('<w:tbl>')) {
      lines.push(runsText(block[0]))
      continue
    }
    for (const row of block[0].matchAll(/<w:tr(?:\s[^>]*)?>[\s\S]*?<\/w:tr>/g)) {
      const cells = [...row[0].matchAll(/<w:tc>[\s\S]*?<\/w:tc>/g)].map((cell) =>
        [...cell[0].matchAll(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g)]
          .map((paragraph) => runsText(paragraph[0]))
          .join(' ')
          .trim(),
      )
      lines.push(cells.join(' | '))
    }
    lines.push('')
  }
  return `${lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()}\n`
}

const attribute = (tag: string, name: string): string | undefined => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1]

/** The 0-based column of a cell reference such as `C7`. */
function columnOf(reference: string): number {
  let column = 0
  for (const letter of /^[A-Z]+/i.exec(reference)?.[0].toUpperCase() ?? 'A') {
    column = column * 26 + (letter.charCodeAt(0) - 64)
  }
  return column - 1
}

const csvCell = (value: string): string => (/[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value)

/** The text of a `<si>` or `<is>` string item: its `<t>` runs joined. */
const stringItemText = (xml: string): string =>
  [...xml.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((match) => unescapeXml(match[1])).join('')

function sheetCsv(xml: string, shared: readonly string[]): string {
  const rows: string[] = []
  for (const row of xml.matchAll(/<row(?:\s[^>]*)?>([\s\S]*?)<\/row>/g)) {
    const number = Number(attribute(row[0], 'r') ?? rows.length + 1)
    while (rows.length < number - 1) rows.push('')
    const cells: string[] = []
    for (const cell of row[1].matchAll(/<c(\s[^>]*)?(?:\/>|>([\s\S]*?)<\/c>)/g)) {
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
      cells[at] = csvCell(value)
    }
    rows.push(cells.join(','))
  }
  return `${rows.join('\n').replace(/\n+$/, '')}\n`
}

/** The sheets of an Excel workbook as CSV, in workbook order. Dates come out as Excel's serial numbers. */
export async function xlsxSheets(bytes: Uint8Array): Promise<{ name: string; csv: string }[]> {
  const zip = await JSZip.loadAsync(bytes)
  const workbook = await zip.file('xl/workbook.xml')?.async('string')
  if (workbook === undefined) throw new Error('not an Excel workbook')
  const relations = (await zip.file('xl/_rels/workbook.xml.rels')?.async('string')) ?? ''
  const targets = new Map<string, string>()
  for (const relation of relations.matchAll(/<Relationship\s[^>]*>/g)) {
    const id = attribute(relation[0], 'Id')
    const target = attribute(relation[0], 'Target')
    if (id !== undefined && target !== undefined) targets.set(id, target)
  }
  const sharedXml = (await zip.file('xl/sharedStrings.xml')?.async('string')) ?? ''
  const shared = [...sharedXml.matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/g)].map((item) => stringItemText(item[1] ?? ''))
  const sheets: { name: string; csv: string }[] = []
  for (const sheet of workbook.matchAll(/<sheet\s[^>]*>/g)) {
    if (sheets.length >= MAX_SHEETS) break
    const name = unescapeXml(attribute(sheet[0], 'name') ?? `Sheet${sheets.length + 1}`)
    const target = targets.get(attribute(sheet[0], 'r:id') ?? '') ?? `worksheets/sheet${sheets.length + 1}.xml`
    const path = target.startsWith('/') ? target.slice(1) : `xl/${target}`
    const xml = await zip.file(path)?.async('string')
    if (xml !== undefined) sheets.push({ name, csv: sheetCsv(xml, shared) })
  }
  return sheets
}

const megabytes = (bytes: number): string => `${Math.round(bytes / (1024 * 1024))} MB`

/**
 * Turns the files the user attached into what the agent can read: text files for the shell (txt, csv, and the text
 * of docx and xlsx) and files the model reads itself (pdf, png, jpeg). A file that cannot be used is refused by name.
 */
export async function prepareAttachments(files: readonly PickedFile[]): Promise<PreparedAttachments> {
  const prepared: PreparedAttachments = { shellFiles: [], modelFiles: [], notes: [], refused: [] }
  const taken = new Set<string>()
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
      } else if (extension === 'docx') {
        const path = `${ATTACHMENTS_ROOT}/${safeName(file.name.replace(/\.docx$/i, '.txt'), taken)}`
        prepared.shellFiles.push({ path, content: clip(await docxText(file.bytes)) })
        prepared.notes.push(`${file.name}: its text is in ${path}`)
      } else if (extension === 'xlsx') {
        const sheets = await xlsxSheets(file.bytes)
        if (sheets.length === 0) throw new Error('the workbook has no sheets')
        const base = file.name.replace(/\.xlsx$/i, '')
        const paths = sheets.map((sheet) => {
          const path = `${ATTACHMENTS_ROOT}/${safeName(`${base}.${sheet.name}.csv`, taken)}`
          prepared.shellFiles.push({ path, content: clip(sheet.csv) })
          return path
        })
        prepared.notes.push(`${file.name}: one CSV per sheet, ${paths.join(', ')}`)
      } else {
        const path = `${ATTACHMENTS_ROOT}/${safeName(file.name, taken)}`
        prepared.shellFiles.push({ path, content: clip(decodeText(file.bytes)) })
        prepared.notes.push(`${file.name}: in ${path}`)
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
