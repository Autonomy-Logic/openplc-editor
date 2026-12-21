// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'

import { agentShellSession, AgentShellSession, endAgentShellSession } from '../session'

let store: OpenPLCStore
let session: AgentShellSession

async function run(command: string) {
  const result = await session.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result
}

const FB = 'pous/function-blocks/Fb.st'
const IL = 'pous/programs/Il.il'
const LD = 'pous/programs/Lad.ld'
const FBD = 'pous/programs/Fbd.fbd'
const REC = 'datatypes/Rec.dt'
const MODE = 'datatypes/Mode.dt'
const SAMPLES = 'datatypes/Samples.dt'
const GVL = 'globals/Plant.gvl'
const RESOURCE = 'globals/Resource.var'

const write = (path: string, lines: string[]) => session.run(`cat > ${path} <<'EOF'\n${lines.join('\n')}\nEOF`)

/** Writes `lines` to `path`, expects success, and returns the file as it reads back. */
async function kept(path: string, lines: string[]): Promise<string> {
  const result = await write(path, lines)
  expect(result.stderr).toBe('')
  expect(result.exitCode).toBe(0)
  return (await run(`cat ${path}`)).stdout
}

/** Writes `lines` to `path`, expects a refusal, and checks the file still holds what it held before. */
async function refused(path: string, lines: string[]): Promise<string> {
  const before = (await run(`cat ${path}`)).stdout
  const result = await write(path, lines)
  expect(result.exitCode).toBe(1)
  expect((await run(`cat ${path}`)).stdout).toBe(before)
  return result.stderr
}

const fb = (head: string[], body: string[], tail: string[] = []): string[] => [
  ...head,
  '  VAR_INPUT',
  '    A : BOOL;',
  '  END_VAR',
  '  VAR',
  '    C : BOOL;',
  '  END_VAR',
  '',
  ...body,
  'END_FUNCTION_BLOCK',
  ...tail,
]

beforeEach(async () => {
  store = createTestStore()
  session = agentShellSession(store)
  await run('openplc pou create Fb --type function-block --language st')
  await run('openplc pou create Il --type program --language il')
  await run('openplc pou create Lad --type program --language ld')
  await run('openplc pou create Fbd --type program --language fbd')
  await run('openplc datatype create Rec --kind structure')
  await run('openplc datatype create Mode --kind enumerated')
  await run('openplc datatype create Samples --kind array')
  await run('openplc gvl create Plant')
})

afterEach(() => endAgentShellSession(store))

describe('comments in a Structured Text or IL POU', () => {
  it('keeps the description above the header, comments in the VAR blocks and in the body', async () => {
    const text = await kept(FB, [
      '(* Debounces A *)',
      'FUNCTION_BLOCK Fb',
      '  VAR_INPUT (* inputs *)',
      '    (* the raw signal *)',
      '    A : BOOL; (* raw *)',
      '  END_VAR',
      '  (* state *)',
      '  VAR',
      '    C : BOOL; // copy',
      '  END_VAR',
      '(* first line of the body *)',
      'C := A; // copy it',
      'END_FUNCTION_BLOCK',
    ])
    for (const comment of [
      '(* Debounces A *)',
      'VAR_INPUT (* inputs *)',
      '(* the raw signal *)',
      'A : BOOL; (* raw *)',
      '(* state *)',
      'C : BOOL; // copy',
      '(* first line of the body *)',
      'C := A; // copy it',
    ]) {
      expect(text).toContain(comment)
    }
  })

  it('keeps a comment right after the header of a POU with no VAR block: it is the first line of the body', async () => {
    await run('openplc pou create Fn --type function --language st')
    const text = await kept('pous/functions/Fn.st', [
      'FUNCTION Fn : INT',
      '(* always one *)',
      'Fn := 1;',
      'END_FUNCTION',
    ])
    expect(text).toContain('(* always one *)')
  })

  it('refuses a comment between the header and the first VAR block, naming the line', async () => {
    const stderr = await refused(FB, fb(['FUNCTION_BLOCK Fb', '(* inputs follow *)'], ['C := A;']))
    expect(stderr).toContain(
      'line 2: a comment between the FUNCTION_BLOCK line and the first VAR block is not kept; put it in the body or on a variable declaration',
    )
  })

  it('refuses a comment whose text holds VAR with the same message', async () => {
    const stderr = await refused(FB, fb(['FUNCTION_BLOCK Fb', '(* the VAR blocks follow *)'], ['C := A;']))
    expect(stderr).toContain('line 2: a comment between the FUNCTION_BLOCK line and the first VAR block is not kept')
  })

  it('refuses a comment on the header line', async () => {
    const stderr = await refused(FB, fb(['FUNCTION_BLOCK Fb (* debounce *)'], ['C := A;']))
    expect(stderr).toContain('line 1: a comment on the FUNCTION_BLOCK line is not kept')
  })

  it('refuses a second comment before the header instead of failing to find the header', async () => {
    const stderr = await refused(FB, fb(['(* description *)', '(* more *)', 'FUNCTION_BLOCK Fb'], ['C := A;']))
    expect(stderr).toContain(
      'line 2: a comment before the FUNCTION_BLOCK line is not kept: only one (* ... *) comment, the description of the POU, stands above it',
    )
    expect(stderr).not.toContain('Could not find')
  })

  it('refuses a // comment before the header, which is not a description', async () => {
    const stderr = await refused(FB, fb(['// description', 'FUNCTION_BLOCK Fb'], ['C := A;']))
    expect(stderr).toContain('line 1: a comment before the FUNCTION_BLOCK line is not kept')
  })

  it('refuses comments after the END keyword, on its line or below', async () => {
    const onLine = await refused(FB, [
      ...fb(['FUNCTION_BLOCK Fb'], ['C := A;']).slice(0, -1),
      'END_FUNCTION_BLOCK (* end *)',
    ])
    expect(onLine).toContain('line 10: a comment after END_FUNCTION_BLOCK is not kept')
    const below = await refused(FB, fb(['FUNCTION_BLOCK Fb'], ['C := A;'], ['(* end *)']))
    expect(below).toContain('line 11: a comment after END_FUNCTION_BLOCK is not kept')
  })

  it('names every misplaced comment of the write', async () => {
    const stderr = await refused(FB, fb(['FUNCTION_BLOCK Fb', '(* one *)'], ['C := A;'], ['(* two *)', '(* three *)']))
    expect(stderr).toContain('line 2: a comment between')
    expect(stderr).toContain('(also not kept: the comments on line 12, 13)')
  })

  it('does the same for an IL program', async () => {
    const stderr = await refused(IL, [
      'PROGRAM Il',
      '(* x *)',
      '  VAR',
      '    A : BOOL;',
      '  END_VAR',
      'LD A',
      'ST A',
      'END_PROGRAM',
    ])
    expect(stderr).toContain('line 2: a comment between the PROGRAM line and the first VAR block is not kept')
    const text = await kept(IL, [
      'PROGRAM Il',
      '  VAR',
      '    A : BOOL; (* lamp *)',
      '  END_VAR',
      'LD A (* load *)',
      'ST A',
      'END_PROGRAM',
    ])
    expect(text).toContain('A : BOOL; (* lamp *)')
    expect(text).toContain('LD A (* load *)')
  })
})

describe('comments in a Ladder or FBD POU', () => {
  const ladder = (head: string[], tail: string[] = []): string[] => [
    ...head,
    '  VAR',
    '    A : BOOL; (* start *)',
    '    B : BOOL;',
    '  END_VAR',
    'RUNG r1 "seal"',
    '  A -> B;',
    'END_PROGRAM',
    ...tail,
  ]

  it('keeps the description, the declaration comments and the rung comment', async () => {
    const text = await kept(LD, ladder(['(* Lamp logic *)', 'PROGRAM Lad']))
    expect(text).toContain('(* Lamp logic *)')
    expect(text).toContain('A : BOOL; (* start *)')
    expect(text).toContain('RUNG r1 "seal"')
  })

  it('refuses a comment before the first VAR block or after END_PROGRAM, pointing to the rung header', async () => {
    const between = await refused(LD, ladder(['PROGRAM Lad', '(* x *)']))
    expect(between).toContain(
      'line 2: a comment between the PROGRAM line and the first VAR block is not kept; put it in a rung header (RUNG id "comment") or on a variable declaration',
    )
    const after = await refused(LD, ladder(['PROGRAM Lad'], ['(* x *)']))
    expect(after).toContain('line 9: a comment after END_PROGRAM is not kept')
  })

  it('refuses a comment between the header and the declarations of an FBD POU, pointing to COMMENT', async () => {
    const lines = [
      'PROGRAM Fbd',
      '(* x *)',
      '  VAR',
      '    A : BOOL;',
      '    B : BOOL;',
      '  END_VAR',
      '@o = OUT B := A',
      'END_PROGRAM',
    ]
    const stderr = await refused(FBD, lines)
    expect(stderr).toContain('put it in a COMMENT element or on a variable declaration')
  })
})

describe('comments in a data type', () => {
  it('keeps the comment after a structure field, // ones as (* *)', async () => {
    const text = await kept(REC, [
      'TYPE',
      '  Rec : STRUCT',
      '    Speed : INT; (* rpm *)',
      '    On, Off : BOOL; // flags',
      '  END_STRUCT;',
      'END_TYPE',
    ])
    expect(text).toContain('Speed : INT; (* rpm *)')
    expect(text).toContain('(* flags *)')
  })

  it.each([
    ['before TYPE', ['(* x *)', 'TYPE', '  Rec : STRUCT', '    Speed : INT;', '  END_STRUCT;', 'END_TYPE'], 1],
    ['on the STRUCT line', ['TYPE', '  Rec : STRUCT (* x *)', '    Speed : INT;', '  END_STRUCT;', 'END_TYPE'], 2],
    [
      'on its own line among the fields',
      ['TYPE', '  Rec : STRUCT', '    (* x *)', '    Speed : INT;', '  END_STRUCT;', 'END_TYPE'],
      3,
    ],
    ['after END_STRUCT', ['TYPE', '  Rec : STRUCT', '    Speed : INT;', '  END_STRUCT; (* x *)', 'END_TYPE'], 4],
    ['after END_TYPE', ['TYPE', '  Rec : STRUCT', '    Speed : INT;', '  END_STRUCT;', 'END_TYPE', '(* x *)'], 6],
  ])('refuses a comment %s', async (_, lines, line) => {
    const stderr = await refused(REC, lines)
    expect(stderr).toContain(
      `line ${line}: a comment here is not kept: a data type keeps only a comment after a structure field`,
    )
  })

  it('refuses a comment in an enumeration or an array, which keep none', async () => {
    expect(await refused(MODE, ['TYPE', '  Mode : (Idle, Run) := Idle; (* x *)', 'END_TYPE'])).toContain(
      'Enumerations and arrays keep none',
    )
    expect(await refused(SAMPLES, ['TYPE', '  Samples : ARRAY [0..9] OF REAL; // x', 'END_TYPE'])).toContain(
      'line 2: a comment here is not kept',
    )
  })
})

describe('comments in the globals', () => {
  it('keeps the comment after a resource global declaration, // ones as (* *)', async () => {
    const text = await kept(RESOURCE, [
      'VAR',
      '  Line_Speed : INT := 3; (* rpm *)',
      '  Line_Max : INT; // max',
      'END_VAR',
    ])
    expect(text).toContain('Line_Speed : INT := 3; (* rpm *)')
    expect(text).toContain('Line_Max : INT; (* max *)')
  })

  it('refuses a resource global comment anywhere else', async () => {
    const stderr = await refused(RESOURCE, ['VAR (* x *)', '  (* y *)', '  Line_Speed : INT;', 'END_VAR'])
    expect(stderr).toContain(
      'line 1: a comment here is not kept: the resource globals keep only a comment after a declaration, on the same line',
    )
    expect(stderr).toContain('(also not kept: the comment on line 2)')
  })

  it('refuses any comment in a global variable list, a declaration comment included', async () => {
    const stderr = await refused(GVL, ['VAR_GLOBAL', '  Pressure : REAL; (* bar *)', 'END_VAR'])
    expect(stderr).toContain('line 2: a global variable list keeps no comments, not even on a declaration; remove it')
    expect(await kept(GVL, ['VAR_GLOBAL', '  Pressure : REAL;', 'END_VAR'])).toContain('Pressure : REAL;')
  })
})

describe('comments in other code files', () => {
  it('keeps an HMI screen as written, comments included', async () => {
    await run('openplc hmi create screen Home')
    const path = (await run('find /project/hmi -name "Home*"')).stdout.trim()
    const current = (await run(`cat ${path}`)).stdout
    const [header, ...rest] = current.trimEnd().split('\n')
    const text = await kept(path, [header, '(* the home screen *)', ...rest, '(* after the end *)'])
    expect(text).toContain('(* the home screen *)')
    expect(text).toContain('(* after the end *)')
  })

  it('checks the header of a Python POU and leaves its body alone', async () => {
    await run('openplc pou create Py --type function-block --language python')
    const path = 'pous/function-blocks/Py.py'
    const stderr = await refused(path, [
      'FUNCTION_BLOCK Py',
      '(* x *)',
      '  VAR_INPUT',
      '    A : INT;',
      '  END_VAR',
      'def block_init():',
      '    pass',
      'END_FUNCTION_BLOCK',
    ])
    expect(stderr).toContain('line 2: a comment between the FUNCTION_BLOCK line and the first VAR block is not kept')
  })
})
