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
      { name: 'IO List', csv: 'Tag,Address\n"Pump, main",,12.5\n', pictures: [] },
      { name: 'Notes', csv: 'check wiring,TRUE\n', pictures: [] },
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

  it('shows the pictures stored in a Word document and marks where each sits', async () => {
    const zip = new JSZip()
    zip.file(
      'word/document.xml',
      '<w:document><w:body><w:p><w:r><w:t>Wiring of terminal X1:</w:t></w:r></w:p>' +
        '<w:p><w:r><w:drawing><a:blip r:embed="rId7"/></w:drawing></w:r></w:p>' +
        '<w:p><w:r><mc:AlternateContent><mc:Choice><wps:wsp><w:txbxContent><w:p><w:r><w:t>Note in a box</w:t></w:r></w:p></w:txbxContent></wps:wsp></mc:Choice>' +
        '<mc:Fallback><w:pict><w:p><w:r><w:t>Note in a box</w:t></w:r></w:p></w:pict></mc:Fallback></mc:AlternateContent></w:r>' +
        '<w:r><w:t>After the box.</w:t></w:r></w:p></w:body></w:document>',
    )
    zip.file(
      'word/_rels/document.xml.rels',
      '<Relationships><Relationship Id="rId7" Type="image" Target="media/image1.png"/></Relationships>',
    )
    zip.file('word/media/image1.png', new Uint8Array([137, 80, 78, 71]))
    zip.file('word/media/image2.emf', new Uint8Array([1, 2, 3]))
    const prepared = await prepareAttachments([
      { name: 'wiring.docx', bytes: await zip.generateAsync({ type: 'uint8array' }) },
    ])
    expect(prepared.shellFiles).toEqual([
      {
        path: '/attachments/wiring.txt',
        content: 'Wiring of terminal X1:\n[picture: image1.png]\nNote in a box\nAfter the box.\n',
      },
    ])
    expect(prepared.modelFiles).toEqual([{ name: 'wiring.docx: image1.png', mediaType: 'image/png', data: 'iVBORw==' }])
    expect(prepared.notes[0]).toContain(
      'pictures from it shown to you in this message, each under its name: image1.png',
    )
    expect(prepared.notes[0]).toContain('pictures not shown: image2.emf (a format that cannot be shown)')
    expect(prepared.notes[0]).toContain('not carried over: drawn shapes and where text boxes are placed')
  })

  it('says which sheet and cell a picture of a workbook sits on', async () => {
    const zip = new JSZip()
    for (const [path, content] of Object.entries(WORKBOOK)) zip.file(path, content)
    zip.file(
      'xl/worksheets/sheet1.xml',
      '<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><drawing r:id="rId1"/></worksheet>',
    )
    zip.file(
      'xl/worksheets/_rels/sheet1.xml.rels',
      '<Relationships><Relationship Id="rId1" Type="drawing" Target="../drawings/drawing1.xml"/></Relationships>',
    )
    zip.file(
      'xl/drawings/drawing1.xml',
      '<xdr:wsDr><xdr:twoCellAnchor><xdr:from><xdr:col>3</xdr:col><xdr:row>5</xdr:row></xdr:from><xdr:pic><xdr:blipFill><a:blip r:embed="rId1"/></xdr:blipFill></xdr:pic></xdr:twoCellAnchor></xdr:wsDr>',
    )
    zip.file(
      'xl/drawings/_rels/drawing1.xml.rels',
      '<Relationships><Relationship Id="rId1" Type="image" Target="../media/image1.jpeg"/></Relationships>',
    )
    zip.file('xl/media/image1.jpeg', new Uint8Array([255, 216, 255]))
    const prepared = await prepareAttachments([
      { name: 'io.xlsx', bytes: await zip.generateAsync({ type: 'uint8array' }) },
    ])
    expect(prepared.modelFiles.map((file) => [file.name, file.mediaType])).toEqual([
      ['io.xlsx: image1.jpeg', 'image/jpeg'],
    ])
    expect(prepared.notes[0]).toContain("image1.jpeg is on sheet 'IO List' at D6")
  })

  it('reads a presentation slide by slide', async () => {
    const bytes = await zipOf({
      'ppt/presentation.xml':
        '<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst></p:presentation>',
      'ppt/_rels/presentation.xml.rels':
        '<Relationships><Relationship Id="rId1" Type="slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="slide" Target="slides/slide2.xml"/></Relationships>',
      'ppt/slides/slide1.xml':
        '<p:sld><a:p><a:r><a:t>Second in order</a:t></a:r></a:p><p:pic><a:blip r:embed="rId3"/></p:pic></p:sld>',
      'ppt/slides/_rels/slide1.xml.rels':
        '<Relationships><Relationship Id="rId3" Type="image" Target="../media/image4.png"/></Relationships>',
      'ppt/slides/slide2.xml': '<p:sld><a:p><a:r><a:t>Pump </a:t></a:r><a:r><a:t>overview</a:t></a:r></a:p></p:sld>',
      'ppt/media/image4.png': 'x',
    })
    const prepared = await prepareAttachments([{ name: 'deck.pptx', bytes }])
    expect(prepared.shellFiles[0]).toEqual({
      path: '/attachments/deck.txt',
      content: '## Slide 1\n\nPump overview\n\n## Slide 2\n\nSecond in order\n[picture: image4.png]\n',
    })
    expect(prepared.modelFiles.map((file) => file.name)).toEqual(['deck.pptx: image4.png'])
  })

  it('reads OpenDocument text and spreadsheets', async () => {
    const text = await zipOf({
      'content.xml':
        '<office:document-content><office:body><office:text><text:h text:outline-level="1">Tank T-2</text:h>' +
        '<text:p>Level &gt; 80<text:s text:c="2"/>starts<text:line-break/>the pump.</text:p>' +
        '<text:p><draw:frame><draw:image xlink:href="Pictures/100.png"/></draw:frame></text:p>' +
        '<table:table table:name="T1"><table:table-row><table:table-cell><text:p>Tag</text:p></table:table-cell><table:table-cell><text:p>Address</text:p></table:table-cell></table:table-row></table:table>' +
        '</office:text></office:body></office:document-content>',
      'Pictures/100.png': 'x',
    })
    const sheet = await zipOf({
      'content.xml':
        '<office:document-content><office:body><office:spreadsheet><table:table table:name="IO">' +
        '<table:table-row><table:table-cell office:value-type="string"><text:p>P1</text:p></table:table-cell><table:table-cell table:number-columns-repeated="2"/><table:table-cell office:value-type="float"><text:p>12.5</text:p></table:table-cell><table:table-cell table:number-columns-repeated="1020"/></table:table-row>' +
        '</table:table></office:spreadsheet></office:body></office:document-content>',
    })
    const prepared = await prepareAttachments([
      { name: 'spec.odt', bytes: text },
      { name: 'io.ods', bytes: sheet },
    ])
    expect(prepared.refused).toEqual([])
    expect(prepared.shellFiles).toEqual([
      {
        path: '/attachments/spec.txt',
        content: 'Tank T-2\nLevel > 80  starts\nthe pump.\n[picture: 100.png]\nTag | Address\n',
      },
      { path: '/attachments/io.IO.csv', content: 'P1,,,12.5\n' },
    ])
    expect(prepared.modelFiles.map((file) => file.name)).toEqual(['spec.odt: 100.png'])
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
