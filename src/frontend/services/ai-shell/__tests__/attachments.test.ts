// @vitest-environment node
import { createTestStore } from '@root/frontend/store/testing'
import JSZip from 'jszip'

import { buildAgentPrompt } from '../agent-prompt'
import { AgentShell } from '../agent-shell'
import { docxText, MAX_ATTACHMENTS, prepareAttachments, promptWithAttachments, xlsxSheets } from '../attachments'
import { AgentOverlay } from '../overlay'

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text)

async function zipOf(files: Record<string, string>): Promise<Uint8Array> {
  const zip = new JSZip()
  for (const [path, content] of Object.entries(files)) zip.file(path, content)
  return zip.generateAsync({ type: 'uint8array' })
}

const DOCUMENT = [
  '<?xml version="1.0"?><w:document xmlns:w="x"><w:body>',
  '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Pump station</w:t></w:r></w:p>',
  '<w:p><w:r><w:t xml:space="preserve">Start when level &gt; 80 </w:t></w:r><w:r><w:t>&amp; stop at 20.</w:t></w:r></w:p>',
  '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Tag</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Address</w:t></w:r></w:p></w:tc></w:tr>',
  '<w:tr><w:tc><w:p><w:r><w:t>P1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>%QX0.0</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
  '<w:sectPr/></w:body></w:document>',
].join('')

const WORKBOOK = {
  'xl/workbook.xml':
    '<workbook xmlns:r="r"><sheets><sheet name="IO List" sheetId="1" r:id="rId1"/><sheet name="Notes" sheetId="2" r:id="rId2"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels':
    '<Relationships><Relationship Id="rId1" Type="t" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="t" Target="worksheets/sheet2.xml"/></Relationships>',
  'xl/sharedStrings.xml':
    '<sst><si><t>Tag</t></si><si><t>Address</t></si><si><r><t>Pump, </t></r><r><t>main</t></r></si></sst>',
  'xl/worksheets/sheet1.xml':
    '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>' +
    '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="C2"><v>12.5</v></c></row></sheetData></worksheet>',
  'xl/worksheets/sheet2.xml':
    '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>check wiring</t></is></c><c r="B1" t="b"><v>1</v></c></row></sheetData></worksheet>',
}

describe('files the user attaches for the agent', () => {
  it('reads the text of a Word document, a table row as cells', async () => {
    const text = await docxText(await zipOf({ 'word/document.xml': DOCUMENT }))
    expect(text).toBe('Pump station\nStart when level > 80 & stop at 20.\nTag | Address\nP1 | %QX0.0\n')
  })

  it('reads each sheet of a workbook as CSV, keeping column positions', async () => {
    const sheets = await xlsxSheets(await zipOf(WORKBOOK))
    expect(sheets).toEqual([
      { name: 'IO List', csv: 'Tag,Address\n"Pump, main",,12.5\n' },
      { name: 'Notes', csv: 'check wiring,TRUE\n' },
    ])
  })

  it('puts text files in the attachments folder and gives images and PDFs to the model', async () => {
    const prepared = await prepareAttachments([
      { name: 'io list.csv', bytes: bytesOf(String.fromCharCode(0xfeff) + 'tag,addr\nP1,%QX0.0\n') },
      { name: 'spec.docx', bytes: await zipOf({ 'word/document.xml': DOCUMENT }) },
      { name: 'io.xlsx', bytes: await zipOf(WORKBOOK) },
      { name: 'panel.PNG', bytes: new Uint8Array([137, 80, 78, 71]) },
      { name: 'manual.pdf', bytes: bytesOf('%PDF-1.4') },
    ])
    expect(prepared.refused).toEqual([])
    expect(prepared.shellFiles.map((file) => file.path)).toEqual([
      '/attachments/io_list.csv',
      '/attachments/spec.txt',
      '/attachments/io.IO_List.csv',
      '/attachments/io.Notes.csv',
    ])
    expect(prepared.shellFiles[0].content).toBe('tag,addr\nP1,%QX0.0\n')
    expect(prepared.modelFiles).toEqual([
      { name: 'panel.PNG', mediaType: 'image/png', data: 'iVBORw==' },
      { name: 'manual.pdf', mediaType: 'application/pdf', data: 'JVBERi0xLjQ=' },
    ])
    expect(prepared.notes).toHaveLength(5)
    expect(promptWithAttachments('Map these tags', prepared.notes)).toContain(
      'Files the user attached to this message:\n- io list.csv: in /attachments/io_list.csv',
    )
  })

  it('refuses a type it cannot read, an empty file, a broken document and a file past the count', async () => {
    const many = Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, n) => ({ name: `n${n}.txt`, bytes: bytesOf('x') }))
    expect((await prepareAttachments(many)).refused).toEqual([`n${MAX_ATTACHMENTS}.txt: at most 5 files per message`])
    const prepared = await prepareAttachments([
      { name: 'run.exe', bytes: bytesOf('MZ') },
      { name: 'empty.txt', bytes: new Uint8Array() },
      { name: 'broken.docx', bytes: bytesOf('not a zip') },
    ])
    expect(prepared.shellFiles).toEqual([])
    expect(prepared.modelFiles).toEqual([])
    expect(prepared.refused[0]).toContain('run.exe: not a supported type')
    expect(prepared.refused[1]).toBe('empty.txt: the file is empty')
    expect(prepared.refused[2]).toContain('broken.docx: could not be read')
  })

  it('gives two files of the same name different paths', async () => {
    const prepared = await prepareAttachments([
      { name: 'notes.txt', bytes: bytesOf('a') },
      { name: 'notes.txt', bytes: bytesOf('b') },
    ])
    expect(prepared.shellFiles.map((file) => file.path)).toEqual(['/attachments/notes.txt', '/attachments/notes_2.txt'])
  })

  it('shows an attached file to the shell without making it a project change', async () => {
    const store = createTestStore()
    const overlay = new AgentOverlay(store)
    const shell = new AgentShell(overlay)
    await shell.putFiles([{ path: '/attachments/io_list.csv', content: 'tag,addr\nP1,%QX0.0\n' }])
    const result = await shell.run('ls /attachments && grep -c P1 /attachments/io_list.csv')
    expect(result.stdout).toBe('io_list.csv\n1\n')
    expect(result.exitCode).toBe(0)
    expect(overlay.hasPending()).toBe(false)
  })

  it('tells the agent about the web tools only when the runner has them', () => {
    const store = createTestStore()
    const skills = new AgentShell(new AgentOverlay(store)).skills
    expect(buildAgentPrompt(store, skills)).not.toContain('WebSearch')
    const prompt = buildAgentPrompt(store, skills, { web: true })
    expect(prompt).toContain('WebSearch')
    expect(prompt).toContain('/attachments')
  })
})
