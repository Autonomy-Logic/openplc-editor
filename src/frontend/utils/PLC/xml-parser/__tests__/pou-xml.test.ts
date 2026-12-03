import { parseInterfaceXml, parsePouHeadersXml, parsePousXml } from '../pou-xml'

describe('parseInterfaceXml', () => {
  it('returns an empty variables array with no returnType when interface is empty', () => {
    expect(parseInterfaceXml({})).toEqual({ variables: [] })
  })

  it('categorizes variables by group', () => {
    const result = parseInterfaceXml({
      inputVars: { variable: [{ '@name': 'a', type: { BOOL: '' } }] },
      outputVars: { variable: [{ '@name': 'b', type: { BOOL: '' } }] },
      inOutVars: { variable: [{ '@name': 'c', type: { BOOL: '' } }] },
      externalVars: { variable: [{ '@name': 'd', type: { BOOL: '' } }] },
      localVars: { variable: [{ '@name': 'e', type: { BOOL: '' } }] },
      tempVars: { variable: [{ '@name': 'f', type: { BOOL: '' } }] },
    })
    expect(result.variables.map((v) => [v.name, v.class])).toEqual([
      ['a', 'input'],
      ['b', 'output'],
      ['c', 'inOut'],
      ['d', 'external'],
      ['e', 'local'],
      ['f', 'temp'],
    ])
  })

  it('parses a base-type returnType', () => {
    const result = parseInterfaceXml({ returnType: { INT: '' } })
    expect(result.returnType).toBe('INT')
  })

  it('parses a derived returnType', () => {
    const result = parseInterfaceXml({ returnType: { derived: { '@name': 'MyType' } } })
    expect(result.returnType).toBe('MyType')
  })
})

describe('parsePousXml', () => {
  it('parses an ST program with documentation', () => {
    const { pous, warnings } = parsePousXml([
      {
        '@name': 'main',
        '@pouType': 'program',
        interface: {},
        documentation: { 'xhtml:p': 'A program' },
        body: { ST: { 'xhtml:p': 'x := 1;' } },
      },
    ])
    expect(warnings).toEqual([])
    expect(pous).toEqual([
      {
        name: 'main',
        pouType: 'program',
        interface: { variables: [] },
        body: { language: 'st', value: 'x := 1;' },
        documentation: 'A program',
      },
    ])
  })

  it('reads the body language from the POU addData when the ST body is Python', () => {
    const { pous, warnings } = parsePousXml({
      '@name': 'pyFb',
      '@pouType': 'functionBlock',
      interface: {},
      documentation: '',
      body: { ST: { 'xhtml:p': 'print("hi")' } },
      addData: {
        data: {
          '@name': 'openplc.org/pou-body-language',
          '@handleUnknown': 'preserve',
          bodyLanguage: { '@value': 'python' },
        },
      },
    })
    expect(pous[0].body).toEqual({ language: 'python', value: 'print("hi")' })
    expect(warnings).toEqual([])
  })

  it('keeps ST for an ST body whose addData carries another vendor extension', () => {
    const { pous, warnings } = parsePousXml({
      '@name': 'stProg',
      '@pouType': 'program',
      interface: {},
      documentation: '',
      body: { ST: { 'xhtml:p': 'x := 1;' } },
      addData: { data: { '@name': 'other.org/thing', '@handleUnknown': 'discard' } },
    })
    expect(pous[0].body.language).toBe('st')
    expect(warnings).toEqual([])
  })

  it('warns and falls back to ST when the addData language is not a text body language', () => {
    const { pous, warnings } = parsePousXml({
      '@name': 'weird',
      '@pouType': 'program',
      interface: {},
      documentation: '',
      body: { ST: { 'xhtml:p': 'x := 1;' } },
      addData: {
        data: {
          '@name': 'openplc.org/pou-body-language',
          '@handleUnknown': 'preserve',
          bodyLanguage: { '@value': 'ld' },
        },
      },
    })
    expect(pous[0].body.language).toBe('st')
    expect(warnings).toEqual(['POU "weird": unknown body language "ld", imported as ST'])
  })

  it('parses an IL function-block', () => {
    const { pous } = parsePousXml({
      '@name': 'fb1',
      '@pouType': 'functionBlock',
      interface: {},
      documentation: { 'xhtml:p': ' ' },
      body: { IL: { 'xhtml:p': 'LD 1' } },
    })
    expect(pous[0].pouType).toBe('function-block')
    expect(pous[0].body).toEqual({ language: 'il', value: 'LD 1' })
    expect(pous[0].documentation).toBe('')
  })

  it('parses a function with a returnType', () => {
    const { pous } = parsePousXml({
      '@name': 'f1',
      '@pouType': 'function',
      interface: { returnType: { BOOL: '' } },
      documentation: '',
      body: { ST: { 'xhtml:p': 'f1 := TRUE;' } },
    })
    expect(pous[0].interface?.returnType).toBe('BOOL')
  })

  it('parses an LD body', () => {
    const { pous, warnings } = parsePousXml({
      '@name': 'ld1',
      '@pouType': 'program',
      interface: {},
      documentation: '',
      body: { LD: {} },
    })
    expect(warnings).toEqual([])
    expect(pous[0].body.language).toBe('ld')
    expect(pous[0].body.value).toEqual({ name: 'ld1', updated: false, rungs: [] })
  })

  it('parses an FBD body', () => {
    const { pous, warnings } = parsePousXml({
      '@name': 'fbd1',
      '@pouType': 'program',
      interface: {},
      documentation: '',
      body: { FBD: {} },
    })
    expect(warnings).toEqual([])
    expect(pous[0].body.language).toBe('fbd')
    expect(pous[0].body.value).toEqual({
      name: 'fbd1',
      updated: false,
      rung: { comment: '', nodes: [], edges: [], selectedNodes: [] },
    })
  })

  it('warns and skips an SFC body', () => {
    const { pous, warnings } = parsePousXml({
      '@name': 'sfc1',
      '@pouType': 'program',
      interface: {},
      documentation: '',
      body: { SFC: {} },
    })
    expect(pous).toEqual([])
    expect(warnings).toEqual(['POU "sfc1": Sequential Function Chart is not supported by the importer, skipped'])
  })

  it('warns and skips a POU with an unrecognized pouType', () => {
    const { pous, warnings } = parsePousXml({ '@name': 'bad1', '@pouType': 'weird', body: {} })
    expect(pous).toEqual([])
    expect(warnings).toEqual(['POU "bad1": unrecognized pouType "weird", skipped'])
  })

  it('warns and skips a POU with no recognized body language', () => {
    const { pous, warnings } = parsePousXml({
      '@name': 'nobody',
      '@pouType': 'program',
      interface: {},
      documentation: '',
      body: {},
    })
    expect(pous).toEqual([])
    expect(warnings).toEqual(['POU "nobody": no recognized body language found, skipped'])
  })
})

describe('parsePouHeadersXml', () => {
  it('reads every recognised POU interface ahead of the bodies and skips the rest', () => {
    expect(
      parsePouHeadersXml([
        { '@name': 'F', '@pouType': 'function', interface: { returnType: { INT: '' } } },
        { '@name': 'X', '@pouType': 'transition' },
      ]),
    ).toEqual([{ name: 'F', pouType: 'function', interface: { variables: [], returnType: 'INT' }, documentation: '' }])
  })
})
