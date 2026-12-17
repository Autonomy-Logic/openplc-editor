import { parseGraphicalPouFromString, readGraphicalPouSections } from '../pou-text-parser'

const DECLARATIONS = `  VAR
    Start : BOOL;
    Motor : BOOL;
  END_VAR`

const file = (body: string, declarations = `${DECLARATIONS}\n`): string =>
  `PROGRAM Main\n${declarations}\n${body}\nEND_PROGRAM\n`

describe('readGraphicalPouSections with a text-form body', () => {
  it.each([
    ['a rung comment that quotes END_VAR', 'RUNG a "after END_VAR"\n  Start -> Motor;'],
    ['a rung comment that quotes END_PROGRAM', 'RUNG a "runs until END_PROGRAM"\n  Start -> Motor;'],
    [
      'a rung comment that quotes both',
      'RUNG a "VAR x END_VAR END_PROGRAM"\n  Start -> Motor;\nRUNG b\n  Motor -> Start;',
    ],
    ['an indented RUNG line', '  RUNG a "after END_VAR"\n    Start -> Motor;'],
    ['an FBD comment that quotes END_VAR', '@o = OUT Motor := Start\n@c = COMMENT "set before END_VAR"'],
    ['an FBD comment that quotes END_PROGRAM', '@c = COMMENT "END_PROGRAM is not here"\n@o = OUT Motor := Start'],
    [
      'a read-only rung whose Structured Text holds END_VAR',
      'RUNG a READONLY\n  (* Structured Text equivalent:\n    VAR x : BOOL; END_VAR\n  *);',
    ],
  ])('keeps the declarations and the whole body with %s', (_, body) => {
    const sections = readGraphicalPouSections(file(body), 'program')
    expect(sections.variablesText).toBe(DECLARATIONS)
    expect(sections.variables.map((variable) => variable.name)).toEqual(['Start', 'Motor'])
    expect(sections.body).toBe(body.trim())
    expect(sections.bodyLine).toBe(7)
  })

  it('reads a body whose comment quotes VAR and END_VAR when the POU declares nothing', () => {
    const body = 'RUNG a "between VAR and END_VAR"\n  Start -> Motor;'
    const sections = readGraphicalPouSections(file(body, ''), 'program')
    expect(sections.variablesText).toBe('')
    expect(sections.body).toBe(body)
    expect(sections.bodyLine).toBe(3)
  })

  it('does not take a declaration or a comment in the declarations for the start of the body', () => {
    const declarations = `  VAR
    RUNG : BOOL;
    (* RUNG a comes later
    RUNG a "x" *)
    note : STRING := '
@c = no';
  END_VAR`
    const body = 'RUNG a\n  Start -> Motor;'
    const sections = readGraphicalPouSections(file(body, `${declarations}\n`), 'program')
    expect(sections.variablesText).toBe(declarations)
    expect(sections.body).toBe(body)
  })

  it('reports declarations that never reach END_VAR before the body, even when a comment quotes END_VAR', () => {
    const text = 'PROGRAM Main\n  VAR\n    Start : BOOL;\n\nRUNG a "after END_VAR"\n  Start -> Start;\nEND_PROGRAM\n'
    expect(() => readGraphicalPouSections(text, 'program')).toThrow(/missing END_VAR/)
  })

  it('ends a JSON body at the last END keyword, so a string in it can hold the keyword', () => {
    const body = JSON.stringify(
      { name: 'Main', rungs: [{ id: 'a', comment: 'until END_PROGRAM', nodes: [], edges: [] }] },
      null,
      2,
    )
    const pou = parseGraphicalPouFromString(file(body), 'ld', 'program')
    expect(pou.body.value).toEqual(JSON.parse(body))
    expect(pou.interface?.variables.map((variable) => variable.name)).toEqual(['Start', 'Motor'])
  })
})
