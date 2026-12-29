// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'
import type { SystemLibrary, SystemLibraryPou } from '@root/middleware/shared/ports/library-types'

import { AgentShell } from '../agent-shell'
import { AgentOverlay } from '../overlay'

const block = (name: string, extra: Partial<SystemLibraryPou> = {}): SystemLibraryPou => ({
  name,
  type: 'function-block',
  language: 'st',
  body: '',
  documentation: '',
  variables: [
    { name: 'IN', class: 'input', type: { definition: 'base-type', value: 'BOOL' } },
    { name: 'Q', class: 'output', type: { definition: 'base-type', value: 'BOOL' } },
  ],
  ...extra,
})

const library = (name: string, pous: SystemLibraryPou[], extra: Partial<SystemLibrary> = {}): SystemLibrary => ({
  name,
  author: '',
  version: '1.0.0',
  stPath: '',
  cPath: '',
  pous,
  ...extra,
})

const GENERATORS = 'Engineering/signal generators'
const CONTROL = 'Engineering/control'

const OSCAT_SOURCE = [
  '(* @NAME: FT_PROFILE *)',
  'FUNCTION_BLOCK FT_PROFILE',
  '  (* profile body *)',
  'END_FUNCTION_BLOCK',
  '',
  '(*',
  '  PID controller.',
  '  Second comment line.',
  '*)',
  '// revision 2',
  'FUNCTION_BLOCK FT_PID',
  '  VAR_INPUT',
  '    IN : BOOL;',
  '  END_VAR',
  '  Q := IN;',
  'END_FUNCTION_BLOCK',
  '',
  'FUNCTION_BLOCK FT_PIDW',
  'END_FUNCTION_BLOCK',
  '',
].join('\n')

let store: OpenPLCStore
let overlay: AgentOverlay
let shell: AgentShell

const listed = (target: OpenPLCStore = store): string[] =>
  (target.getState().project.data.libraries ?? []).map((ref) => ref.name)

beforeEach(() => {
  store = createTestStore()
  expect(store.getState().pouActions.create({ type: 'program', name: 'main', language: 'st' }).ok).toBe(true)
  const actions = store.getState().libraryActions
  actions.setSystemLibraries([
    library('iec-standard-fb', [block('TON'), block('R_TRIG')]),
    library('extras', [block('RAMP', { documentation: 'Linear change of the output between two values' })]),
    library(
      'oscat-basic',
      [
        block('GEN_RMP', {
          category: GENERATORS,
          documentation:
            'version 1.2\nprogrammer hugo\ntested by tobias\n\nGEN_RMP generates a ramp on an external var of type real\nwith a programmable period and a programmable delay before every start',
        }),
        block('RMP_SOFT', {
          category: GENERATORS,
          documentation: 'ramp that limits the rise of the output',
        }),
        block('FT_PID', {
          category: CONTROL,
          documentation: 'PID controller with\n   anti windup   and manual mode',
          variables: [
            { name: 'ACT', class: 'input', type: { definition: 'base-type', value: 'REAL' } },
            { name: 'SET', class: 'inOut', type: { definition: 'derived-type', value: 'POINT' } },
            { name: 'Y', class: 'output', type: { definition: 'base-type', value: 'REAL' } },
          ],
        }),
        block('FT_PROFILE', {
          category: CONTROL,
          documentation: 'the output follows a profile of up to four segments, each one a ramp',
        }),
        block('DT_TO_SDT', {
          type: 'function',
          category: 'Time&Date',
          documentation: 'converts date and time to a structured date',
          variables: [
            { name: 'DTI', class: 'input', type: { definition: 'base-type', value: 'DT' } },
            { name: 'OUT', class: 'output', type: { definition: 'derived-type', value: 'SDT' } },
          ],
        }),
      ],
      {
        structs: [{ name: 'POINT', fields: [{ name: 'X', type: { definition: 'base-type', value: 'REAL' } }] }],
        enums: [
          {
            name: 'MODE',
            members: [
              { name: 'OFF', value: 0 },
              { name: 'ON', value: 1 },
            ],
          },
        ],
      },
    ),
    library('motion', [
      block('MC_Power', { category: 'Axis', documentation: 'enables the power stage of an axis' }),
      block('MC_Ramp', { category: 'Axis' }),
    ]),
  ])
  actions.setBundledLibraryNames(['iec-standard-fb', 'extras'])
  actions.setProjectLibraries([{ name: 'oscat-basic', version: '1.0.0' }])
  actions.setLibrarySources({
    'oscat-basic': [
      { fileName: 'types.st', source: 'TYPE POINT : STRUCT X : REAL; END_STRUCT END_TYPE\n' },
      { fileName: 'control.st', source: OSCAT_SOURCE },
    ],
  })
  overlay = new AgentOverlay(store)
  shell = new AgentShell(overlay)
})

const run = async (command: string): Promise<string> => {
  const result = await shell.run(command)
  expect(result.stderr).toBe('')
  expect(result.exitCode).toBe(0)
  return result.stdout
}

describe('openplc library list, add, remove', () => {
  it('lists the installed libraries by what the project does with them, then how to explore them', async () => {
    store.getState().libraryActions.setProjectLibraries([
      { name: 'oscat-basic', version: '1.0.0' },
      { name: 'gone', version: '2.0.0' },
    ])
    expect(await run('openplc library list')).toBe(
      [
        'Always on (pre-installed):',
        '  iec-standard-fb 1.0.0 (2 blocks)',
        '  extras 1.0.0 (1 blocks)',
        'Added to this project:',
        '  oscat-basic 1.0.0 (5 blocks)',
        'Installed, not added (openplc library add <name>):',
        '  motion 1.0.0 (2 blocks)',
        'Listed by the project but not installed on this computer:',
        '  gone',
        'Explore: openplc library blocks <library>, openplc library search <words>, openplc library show <Block>',
        '',
      ].join('\n'),
    )
    expect(overlay.pendingCommands()).toEqual([])
  })

  it('adds a library pending review, after which its blocks are no longer marked as not added', async () => {
    expect(await run('openplc library show MC_Power')).toContain('openplc library add motion')
    const added = await shell.run('openplc library add motion')
    expect(added.stdout).toContain('Add library motion (pending review)')
    expect(listed()).toEqual(['oscat-basic'])
    expect(await run('openplc library show MC_Power')).not.toContain('openplc library add motion')
    expect((await shell.run('cat /project/project.json')).stdout).toContain('"motion"')
    expect((await overlay.acceptAll()).ok).toBe(true)
    expect(listed()).toEqual(['oscat-basic', 'motion'])
  })

  it('refuses adding a library that is always on, already added or not installed', async () => {
    expect((await shell.run('openplc library add iec-standard-fb')).stderr).toContain('is always on')
    expect((await shell.run('openplc library add oscat-basic')).stderr).toContain('is already added')
    const unknown = await shell.run('openplc library add nope')
    expect(unknown.exitCode).toBe(1)
    expect(unknown.stderr).toContain('nope is not installed on this computer (installed, not added: motion)')
  })

  it('removes a library, and refuses while a POU uses one of its blocks', async () => {
    const declared = await shell.run(
      `sed -i 's/END_VAR/  Loop : FT_PROFILE;\\nEND_VAR/' pous/programs/main.st && grep -c FT_PROFILE pous/programs/main.st`,
    )
    expect(declared.stdout.trim()).toBe('1')
    const refused = await shell.run('openplc library remove oscat-basic')
    expect(refused.exitCode).toBe(1)
    expect(refused.stderr).toContain('oscat-basic is in use')
    await overlay.rejectAll()
    const removed = await shell.run('openplc library remove oscat-basic && openplc library list')
    expect(removed.stdout).toContain('Remove library oscat-basic (pending review)')
    expect(removed.stdout).toContain('Added to this project:\n  none')
    expect((await shell.run('openplc library remove iec-standard-fb')).stderr).toContain('always on')
    expect((await shell.run('openplc library remove motion')).stderr).toContain('is not added')
  })

  it('reports usage for a missing name or an unknown verb, with every form', async () => {
    expect((await shell.run('openplc library add')).exitCode).toBe(2)
    const unknown = await shell.run('openplc library install x')
    expect(unknown.exitCode).toBe(2)
    for (const form of [
      'list',
      'blocks <library>',
      'search <word>',
      'show <Block>',
      'source <Block>',
      'types <library>',
    ])
      expect(unknown.stderr).toContain(`openplc library ${form}`)
    const help = await run('openplc help library')
    for (const form of ['blocks <library> <category>', 'add <name>', 'remove <name>', '--names'])
      expect(help).toContain(form)
  })
})

describe('the libraries are not files', () => {
  it('has no /libraries folder, before or after a library is added', async () => {
    expect((await shell.run('ls /libraries')).exitCode).not.toBe(0)
    await shell.run('openplc library add motion')
    expect((await shell.run('test -e /libraries')).exitCode).not.toBe(0)
    expect((await shell.run('ls /')).stdout).not.toContain('libraries')
    expect((await shell.run('find / -name "*.st" -path "*oscat*"')).stdout.trim()).toBe('')
  })
})

describe('openplc library blocks', () => {
  it('prints the category tree with counts, and no block name, for a library with categories', async () => {
    expect(await run('openplc library blocks oscat-basic')).toBe(
      [
        'oscat-basic: 5 blocks in 2 categories',
        '  Engineering (4)',
        '    signal generators (2)',
        '    control (2)',
        '  Time&Date (1)',
        'Blocks of one: openplc library blocks oscat-basic <category> (path with /, quoted when it has a space or &)',
        '',
      ].join('\n'),
    )
  })

  it('prints the block names of a library with no categories', async () => {
    expect(await run('openplc library blocks IEC-Standard-FB')).toBe(
      ['iec-standard-fb: 2 blocks', '  TON (FB)', '  R_TRIG (FB)', ''].join('\n'),
    )
    expect(await run('openplc library blocks extras')).not.toContain('Linear')
  })

  it('prints the names in a category, sub-categories under their own heading', async () => {
    expect(await run('openplc library blocks oscat-basic engineering')).toBe(
      [
        'oscat-basic / Engineering / signal generators (2):',
        '  GEN_RMP (FB)',
        '  RMP_SOFT (FB)',
        'oscat-basic / Engineering / control (2):',
        '  FT_PID (FB)',
        '  FT_PROFILE (FB)',
        '',
      ].join('\n'),
    )
    const control = ['oscat-basic / Engineering / control (2):', '  FT_PID (FB)', '  FT_PROFILE (FB)', ''].join('\n')
    expect(await run('openplc library blocks oscat-basic ENGINEERING/Control')).toBe(control)
    expect(await run('openplc library blocks oscat-basic engineering/con')).toBe(control)
    expect(await run('openplc library blocks oscat-basic "Engineering/signal generators"')).toContain('GEN_RMP (FB)')
    expect(await run('openplc library blocks oscat-basic Engineering/signal generators')).toContain('GEN_RMP (FB)')
    expect(await run(`openplc library blocks oscat-basic 'Time&Date'`)).toBe(
      ['oscat-basic / Time&Date (1):', '  DT_TO_SDT (F)', ''].join('\n'),
    )
  })

  it('marks a library that is installed but not added', async () => {
    expect(await run('openplc library blocks motion')).toContain(
      'motion: 2 blocks in 1 category (not added: openplc library add motion)',
    )
    expect(await run('openplc library blocks motion axis')).toContain(
      'motion / Axis (2) (not added: openplc library add motion):',
    )
  })

  it('refuses an unknown category by listing the categories, and an unknown library by listing the libraries', async () => {
    const category = await shell.run('openplc library blocks oscat-basic nope')
    expect(category.exitCode).toBe(1)
    expect(category.stdout).toBe('')
    expect(category.stderr).toBe(
      "openplc: oscat-basic has no category 'nope'; categories: Engineering, Engineering/signal generators, Engineering/control, Time&Date\n",
    )
    const flat = await shell.run('openplc library blocks extras Timers')
    expect(flat.exitCode).toBe(1)
    expect(flat.stderr).toContain('extras has no categories')
    const unknown = await shell.run('openplc library blocks nope')
    expect(unknown.exitCode).toBe(1)
    expect(unknown.stderr).toBe(
      "openplc: no installed library 'nope'; installed: iec-standard-fb, extras, oscat-basic, motion\n",
    )
    const usage = await shell.run('openplc library blocks')
    expect(usage.exitCode).toBe(2)
    expect(usage.stderr).toContain('usage: openplc library blocks <library>')
  })

  it('refuses a leading part that fits several categories', async () => {
    store
      .getState()
      .libraryActions.setSystemLibraries([
        library('two', [block('A', { category: 'Time' }), block('B', { category: 'Timers/on' })]),
      ])
    const result = await shell.run('openplc library blocks two tim')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("'tim' is the start of several categories of two: Time, Timers")
    expect(await run('openplc library blocks two time')).toBe(
      ['two / Time (1) (not added: openplc library add two):', '  A (FB)', ''].join('\n'),
    )
  })
})

describe('openplc library search', () => {
  it('lists name matches first without excerpt, then description matches with one, the total first and last', async () => {
    expect(await run('openplc library search ramp')).toBe(
      [
        '5 matches (2 by name, 3 by description)',
        '',
        'By name (2):',
        '  extras',
        '    RAMP (FB)',
        '  motion / Axis (not added: openplc library add motion)',
        '    MC_Ramp (FB)',
        '',
        'By description (3):',
        '  oscat-basic / Engineering / signal generators',
        '    GEN_RMP (FB)  …tested by tobias GEN_RMP generates a ramp on an external var of type…',
        '    RMP_SOFT (FB) ramp that limits the rise of the…',
        '  oscat-basic / Engineering / control',
        '    FT_PROFILE (FB) …to four segments, each one a ramp',
        '',
        '5 matches (2 by name, 3 by description)',
        '',
      ].join('\n'),
    )
  })

  it('finds a block by its name only, whatever the casing, also when it has no description', async () => {
    expect(await run('openplc library search r_TRIG')).toBe(
      [
        '1 match (1 by name, 0 by description)',
        '',
        'By name (1):',
        '  iec-standard-fb',
        '    R_TRIG (FB)',
        '',
        '1 match (1 by name, 0 by description)',
        '',
      ].join('\n'),
    )
  })

  it('finds a block by its description only, with the excerpt on one line across newlines', async () => {
    expect(await run('openplc library search windup')).toBe(
      [
        '1 match (0 by name, 1 by description)',
        '',
        'By description (1):',
        '  oscat-basic / Engineering / control',
        '    FT_PID (FB) PID controller with anti windup and manual mode',
        '',
        '1 match (0 by name, 1 by description)',
        '',
      ].join('\n'),
    )
    expect(await run('openplc library search "tobias gen_rmp"')).toContain(
      'GEN_RMP (FB) version 1.2 programmer hugo tested by tobias GEN_RMP generates a ramp on an external…',
    )
  })

  it('lists a block once, under its name, when the description matches too', async () => {
    const out = await run('openplc library search gen_rmp')
    expect(out).toContain('1 match (1 by name, 0 by description)')
    expect(out.match(/GEN_RMP/g)).toHaveLength(1)
    expect(out).not.toContain('…')
  })

  it('needs every word, each in the name or the description, and cuts around the first one in the description', async () => {
    expect(await run('openplc library search ft_ ramp')).toBe(
      [
        '1 match (0 by name, 1 by description)',
        '',
        'By description (1):',
        '  oscat-basic / Engineering / control',
        '    FT_PROFILE (FB) …to four segments, each one a ramp',
        '',
        '1 match (0 by name, 1 by description)',
        '',
      ].join('\n'),
    )
    const both = await run('openplc library search period delay')
    expect(both).toContain('1 match (0 by name, 1 by description)')
    expect(both).toContain(
      'GEN_RMP (FB) …of type real with a programmable period and a programmable delay before every…',
    )
    expect(await run('openplc library search ft pro')).toContain('1 match (1 by name, 0 by description)')
    expect(await run('openplc library search ramp windup')).toContain('0 matches')
  })

  it('searches one library with --library and one category with --category', async () => {
    const inLibrary = await run('openplc library search ramp --library OSCAT-basic')
    expect(inLibrary).toContain('3 matches (0 by name, 3 by description)')
    expect(inLibrary).not.toContain('extras')
    const inCategory = await run('openplc library search ramp --category engineering/control')
    expect(inCategory).toContain('1 match (0 by name, 1 by description)')
    expect(inCategory).toContain('FT_PROFILE (FB)')
    expect(await run('openplc library search --category=Engineering --library=oscat-basic ramp')).toContain('3 matches')
    expect(await run(`openplc library search date --category 'Time&Date'`)).toContain('DT_TO_SDT (F) converts date and')
    const unknownLibrary = await shell.run('openplc library search ramp --library nope')
    expect(unknownLibrary.exitCode).toBe(1)
    expect(unknownLibrary.stderr).toContain("no installed library 'nope'; installed: iec-standard-fb")
    const unknownCategory = await shell.run('openplc library search ramp --category nope')
    expect(unknownCategory.exitCode).toBe(1)
    expect(unknownCategory.stderr).toContain("no category starts with 'nope'")
  })

  it('prints names only with --names, grouped the same way, wherever the flag stands', async () => {
    const expected = [
      '5 matches (2 by name, 3 by description)',
      '',
      'By name (2):',
      '  extras',
      '    RAMP (FB)',
      '  motion / Axis (not added: openplc library add motion)',
      '    MC_Ramp (FB)',
      '',
      'By description (3):',
      '  oscat-basic / Engineering / signal generators',
      '    GEN_RMP (FB)',
      '    RMP_SOFT (FB)',
      '  oscat-basic / Engineering / control',
      '    FT_PROFILE (FB)',
      '',
      '5 matches (2 by name, 3 by description)',
      '',
    ].join('\n')
    expect(await run('openplc library search ramp --names')).toBe(expected)
    expect(await run('openplc library search --names ramp')).toBe(expected)
  })

  it('says so when nothing matches and suggests other words', async () => {
    expect(await run('openplc library search hysteresis --library extras')).toBe(
      [
        "0 matches: no block in library extras has 'hysteresis' in its name or description.",
        'Try fewer or other words: one word for what the block does, or a synonym.',
        '',
      ].join('\n'),
    )
    expect(await run('openplc library search soft start')).toContain("has every one of 'soft', 'start' in its name")
  })

  it('cuts the excerpt six words either side, and not at all at the start or the end of a description', async () => {
    const words = (from: number, to: number): string =>
      Array.from({ length: to - from + 1 }, (_, index) => `w${from + index}`).join(' ')
    store
      .getState()
      .libraryActions.setSystemLibraries([
        library('text', [
          block('AT_START', { documentation: `needle ${words(1, 9)}` }),
          block('AT_END', { documentation: `${words(1, 9)}\n\tneedle` }),
          block('IN_MIDDLE', { documentation: `${words(1, 9)}\r\n  the\nneedle-like, ${words(11, 19)}` }),
          block('WHOLE', { documentation: `${words(1, 6)} needle ${words(8, 13)}` }),
          block('SPECIAL', { documentation: 'gain (k*p) needle' }),
        ]),
      ])
    store.getState().libraryActions.setBundledLibraryNames(['text'])
    const out = await run('openplc library search needle')
    expect(out).toContain('AT_START (FB)  needle w1 w2 w3 w4 w5 w6…\n')
    expect(out).toContain('AT_END (FB)    …w4 w5 w6 w7 w8 w9 needle\n')
    expect(out).toContain('IN_MIDDLE (FB) …w5 w6 w7 w8 w9 the needle-like, w11 w12 w13 w14 w15 w16…\n')
    expect(out).toContain('WHOLE (FB)     w1 w2 w3 w4 w5 w6 needle w8 w9 w10 w11 w12 w13\n')
    expect(await run('openplc library search "(k*p)"')).toContain('SPECIAL (FB) gain (k*p) needle')
    expect(await run('openplc library search "the  NEEDLE"')).toContain('…w4 w5 w6 w7 w8 w9 the needle-like, w11 w12')
  })

  it('returns every match of a large library, with the total on the first line', async () => {
    const many = Array.from({ length: 700 }, (_, index) =>
      block(`BLOCK_${index}`, {
        category: `Group ${index % 7}`,
        documentation: `scales the value number ${index} linearly`,
      }),
    )
    store.getState().libraryActions.setSystemLibraries([library('big', many)])
    store.getState().libraryActions.setBundledLibraryNames(['big'])
    const out = await run('openplc library search scales --names | grep -c "(FB)"')
    expect(out.trim()).toBe('700')
    const head = await run('openplc library search scales | head -n 1')
    expect(head).toBe('700 matches (0 by name, 700 by description)\n')
  })

  it('reports usage without a word, for an unknown flag and for a flag without its value', async () => {
    for (const command of [
      'search',
      'search --names',
      'search ramp --fuzzy',
      'search ramp --library',
      'search ramp --library --names',
    ]) {
      const result = await shell.run(`openplc library ${command}`)
      expect(result.exitCode).toBe(2)
      expect(result.stderr).toContain('usage: openplc library search <word>')
    }
  })
})

describe('openplc library show', () => {
  it('prints the library, category, kind, full description and declaration of a block', async () => {
    expect(await run('openplc library show ft_pid')).toBe(
      [
        'FT_PID (function block)',
        'Library: oscat-basic',
        'Category: Engineering/control',
        'Description:',
        'PID controller with',
        '   anti windup   and manual mode',
        'Declaration:',
        'FUNCTION_BLOCK FT_PID',
        '  VAR_INPUT',
        '    ACT : REAL;',
        '  END_VAR',
        '  VAR_OUTPUT',
        '    Y : REAL;',
        '  END_VAR',
        '  VAR_IN_OUT',
        '    SET : POINT;',
        '  END_VAR',
        'END_FUNCTION_BLOCK',
        '',
      ].join('\n'),
    )
  })

  it('shows several blocks, a function with its return type and a block with no description or category', async () => {
    const out = await run('openplc library show DT_TO_SDT TON')
    expect(out).toContain(
      'DT_TO_SDT (function)\nLibrary: oscat-basic\nCategory: Time&Date\nDescription:\nconverts date',
    )
    expect(out).toContain('FUNCTION DT_TO_SDT : SDT\n  VAR_INPUT\n    DTI : DT;\n  END_VAR\nEND_FUNCTION\n')
    expect(out).toContain(
      '\nTON (function block)\nLibrary: iec-standard-fb\nDescription: none\nDeclaration:\nFUNCTION_BLOCK TON\n',
    )
  })

  it('shows a block of a library that is not added, saying it must be added before a call', async () => {
    expect(await run('openplc library show MC_POWER')).toContain(
      'Library: motion\nCategory: Axis\nNot callable yet: the library is installed but not added (openplc library add motion)\n',
    )
  })

  it('suggests near names for an unknown block, and still shows the known ones', async () => {
    const result = await shell.run('openplc library show FT_PIDD TON PROFILE')
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain('TON (function block)')
    expect(result.stderr).toBe(
      [
        "openplc: no library block named 'FT_PIDD'; close names: FT_PID (oscat-basic); find a block by what it does: openplc library search <words>",
        "openplc: no library block named 'PROFILE'; close names: FT_PROFILE (oscat-basic); find a block by what it does: openplc library search <words>",
        '',
      ].join('\n'),
    )
    const none = await shell.run('openplc library show ZZZZZZZZ')
    expect(none.stderr).toBe(
      "openplc: no library block named 'ZZZZZZZZ'; find a block by what it does: openplc library search <words>\n",
    )
    expect((await shell.run('openplc library show')).exitCode).toBe(2)
  })
})

describe('openplc library source', () => {
  it('prints one block of a file that holds several, with the comments directly above it', async () => {
    expect(await run('openplc library source ft_pid')).toBe(
      [
        'Library oscat-basic, file control.st:',
        '(*',
        '  PID controller.',
        '  Second comment line.',
        '*)',
        '// revision 2',
        'FUNCTION_BLOCK FT_PID',
        '  VAR_INPUT',
        '    IN : BOOL;',
        '  END_VAR',
        '  Q := IN;',
        'END_FUNCTION_BLOCK',
        '',
      ].join('\n'),
    )
    expect(await run('openplc library source FT_PROFILE')).toBe(
      [
        'Library oscat-basic, file control.st:',
        '(* @NAME: FT_PROFILE *)',
        'FUNCTION_BLOCK FT_PROFILE',
        '  (* profile body *)',
        'END_FUNCTION_BLOCK',
        '',
      ].join('\n'),
    )
  })

  it('reads a block to its own END_ keyword past a commented-out header, in other casing, and every definition', async () => {
    store.getState().libraryActions.setLibrarySources({
      'oscat-basic': [
        {
          fileName: 'a.st',
          source:
            'function dt_to_sdt : SDT\r\n  dt_to_sdt.YEAR := 1;\r\nend_function\r\nFUNCTION_BLOCK DT_TO_SDT_FB\nEND_FUNCTION_BLOCK\n',
        },
        { fileName: 'b.st', source: 'FUNCTION_BLOCK FT_PID\n  (* first *)\nEND_FUNCTION_BLOCK\n' },
        {
          fileName: 'c.st',
          source:
            'FUNCTION_BLOCK FT_PID\n  (* second *)\nEND_FUNCTION_BLOCK\nFUNCTION_BLOCK ft_pid\nEND_FUNCTION_BLOCK\n',
        },
        {
          fileName: 'd.st',
          source:
            'FUNCTION_BLOCK GEN_RMP\n  X := 1;\n  (*\nFUNCTION_BLOCK OTHER\n  *)\n  X := 2;\nEND_FUNCTION_BLOCK\n',
        },
      ],
    })
    expect(await run('openplc library source DT_TO_SDT')).toBe(
      'Library oscat-basic, file a.st:\nfunction dt_to_sdt : SDT\n  dt_to_sdt.YEAR := 1;\nend_function\n',
    )
    expect(await run('openplc library source FT_PID')).toBe(
      [
        'Library oscat-basic, file b.st (definition 1 of 2):',
        'FUNCTION_BLOCK FT_PID',
        '  (* first *)',
        'END_FUNCTION_BLOCK',
        '',
        'Library oscat-basic, file c.st (definition 2 of 2):',
        'FUNCTION_BLOCK FT_PID',
        '  (* second *)',
        'END_FUNCTION_BLOCK',
        '',
      ].join('\n'),
    )
    expect(await run('openplc library source GEN_RMP')).toBe(
      'Library oscat-basic, file d.st:\nFUNCTION_BLOCK GEN_RMP\n  X := 1;\n  (*\nFUNCTION_BLOCK OTHER\n  *)\n  X := 2;\nEND_FUNCTION_BLOCK\n',
    )
  })

  it('ends a definition that lacks its END_ keyword before the next header in code', async () => {
    store.getState().libraryActions.setLibrarySources({
      'oscat-basic': [
        { fileName: 'd.st', source: 'FUNCTION_BLOCK GEN_RMP\n  X := 1;\n\nFUNCTION_BLOCK OTHER\nEND_FUNCTION_BLOCK\n' },
      ],
    })
    expect(await run('openplc library source GEN_RMP')).toBe(
      'Library oscat-basic, file d.st:\nFUNCTION_BLOCK GEN_RMP\n  X := 1;\n',
    )
  })

  it('prints a block that a source file defines but the library does not list', async () => {
    expect(await run('openplc library source ft_pidw')).toBe(
      'Library oscat-basic, file control.st:\nFUNCTION_BLOCK FT_PIDW\nEND_FUNCTION_BLOCK\n',
    )
  })

  it('refuses a block whose library ships no source, an unknown block and a block its files do not define', async () => {
    const none = await shell.run('openplc library source TON')
    expect(none.exitCode).toBe(1)
    expect(none.stdout).toBe('')
    expect(none.stderr).toBe(
      'openplc: library iec-standard-fb ships no source; the pins and description of TON: openplc library show TON\n',
    )
    const unknown = await shell.run('openplc library source FT_PIDD')
    expect(unknown.exitCode).toBe(1)
    expect(unknown.stderr).toContain("no library block named 'FT_PIDD'; close names: FT_PID (oscat-basic)")
    const absent = await shell.run('openplc library source GEN_RMP')
    expect(absent.exitCode).toBe(1)
    expect(absent.stderr).toBe(
      'openplc: the 2 source files of library oscat-basic do not define GEN_RMP as a FUNCTION or FUNCTION_BLOCK\n',
    )
    expect((await shell.run('openplc library source')).exitCode).toBe(2)
    expect((await shell.run('openplc library source TON FT_PID')).stderr).toContain(
      'usage: openplc library source <Block>',
    )
  })
})

// Lines copied from the shipped oscat-basic GEN_RDT.st and PERIOD.st.
const GEN_RDT_SOURCE = [
  'FUNCTION_BLOCK GEN_RDT',
  '',
  'VAR_INPUT',
  '\tEnable\t\t : BOOL := TRUE ;',
  '\tTP_Q\t\t : TIME := t#100ms ; (* Zeit Ausgang auf TRUE *)',
  'END_VAR',
  'VAR_OUTPUT',
  '\txQ\t\t : BOOL ;',
  'END_VAR',
  '',
  '(*',
  'version 1.1\t16 mar. 2008',
  'programmer \tJ. Schohaus',
  '*)',
  '',
  '',
  '(*',
  'FUNCTION_BLOCK RDMTimer',
  '###############################################################################',
  '\t\t Verwendete Bibliotheken\t\t ( * werden im Baustein nicht benötigt )',
  'Beschreibung:',
  '*)',
  '',
  'tonRDMTimer ( IN:= Enable , PT:= tRDMTime );',
  'tof_xQ ( IN:= tonRDMTimer.Q , PT:= TP_Q );',
  '',
  '(* revision history',
  'J. Schohaus\t19. nov 2007\trev 1.0',
  '\torigial version',
  '*)',
  '',
  'END_FUNCTION_BLOCK',
  '',
].join('\n')

const PERIOD_SOURCE = [
  '﻿FUNCTION PERIOD : BOOL',
  'VAR_INPUT',
  '\td1 : DATE;',
  'END_VAR',
  '',
  'IF day2 < day1 THEN',
  '\t(* the period spans over the new year *)',
  '\tPERIOD := dayx <= day2 OR dayx >= day1;',
  'END_IF;',
  '',
  '(* revision history',
  '',
  'hm\t\t22. mar. 2008\trev 1.3',
  '\tfunction would deliver wrong results when d1, d2 or dx are a leap_year',
  '',
  '*)',
  '',
  'END_FUNCTION',
  '',
].join('\n')

describe('openplc library source on shipped library text', () => {
  const sourceOnly = (sources: Record<string, Array<{ fileName: string; source: string }>>): void => {
    store.getState().libraryActions.setLibrarySources(sources)
  }

  it('reads past comment lines that look like headers, to the END_ keyword of the block', async () => {
    store
      .getState()
      .libraryActions.setSystemLibraries([
        library('oscat-basic', [block('GEN_RDT'), block('PERIOD', { type: 'function' })]),
      ])
    sourceOnly({
      'oscat-basic': [
        { fileName: 'GEN_RDT.st', source: GEN_RDT_SOURCE },
        { fileName: 'PERIOD.st', source: PERIOD_SOURCE },
      ],
    })
    expect(await run('openplc library source GEN_RDT')).toBe(
      `Library oscat-basic, file GEN_RDT.st:\n${GEN_RDT_SOURCE.trimEnd()}\n`,
    )
    expect(await run('openplc library source PERIOD')).toBe(
      `Library oscat-basic, file PERIOD.st:\n${PERIOD_SOURCE.replace('﻿', '').trimEnd()}\n`,
    )
    const commented = await shell.run('openplc library source RDMTimer')
    expect(commented.exitCode).toBe(1)
    expect(commented.stdout).toBe('')
    expect(commented.stderr).toContain("no library block named 'RDMTimer'")
  })

  // Lines copied from the shipped standard-widgets element.st, containers.st, display.st and primitives.st.
  const WIDGETS_SOURCE = [
    '(* What screen code may ask any element: where layout put it and how big it wants to be. *)',
    'INTERFACE IHmiElement',
    '  METHOD Right : DINT',
    '  END_METHOD',
    'END_INTERFACE',
    '',
    '(* Base of every element that holds others; only containers may sit directly on a screen. Containers fill',
    '   the room their parent gives them unless AutoSize is turned off. *)',
    "{attribute 'hmi_default' := 'AutoSize := TRUE'}",
    'FUNCTION_BLOCK ABSTRACT HmiContainer EXTENDS HmiElement',
    '  VAR_INPUT',
    "    {attribute 'hmi_color'}",
    '    Fill : UDINT := COLOR.Transparent;',
    '  END_VAR',
    'END_FUNCTION_BLOCK',
    '',
    '(* 270-degree arc gauge; the arc eases toward the value. *)',
    "{attribute 'hmi_palette' := 'Display'}",
    "{attribute 'hmi_default' := 'AutoSize := TRUE'}",
    'FUNCTION_BLOCK HmiGauge EXTENDS HmiElement',
    '  VAR_INPUT',
    "    Caption : STRING(64) := 'Gauge (* END_FUNCTION_BLOCK';",
    '  END_VAR',
    'END_FUNCTION_BLOCK',
    '',
    'FUNCTION HMI_Clear : BOOL',
    '  VAR_INPUT Color : UDINT; END_VAR',
    '  {external hmi_clear((uint32_t)COLOR.get()); }',
    '  HMI_Clear := TRUE;',
    'END_FUNCTION',
    '',
  ]

  beforeEach(() => {
    const actions = store.getState().libraryActions
    actions.setSystemLibraries([
      library('extras', [block('AIN'), block('RAMP')]),
      library('standard-widgets', [block('HMI_Clear', { type: 'function' }), block('HMICONTAINER')]),
    ])
    actions.setBundledLibraryNames(['extras'])
    actions.setProjectLibraries([{ name: 'standard-widgets', version: '1.0.0' }])
    sourceOnly({ 'standard-widgets': [{ fileName: 'widgets.st', source: WIDGETS_SOURCE.join('\n') }] })
  })

  it('reads a header with modifiers and an interface, with the comments and pragmas above them', async () => {
    expect(await run('openplc library source HMICONTAINER')).toBe(
      `Library standard-widgets, file widgets.st:\n${WIDGETS_SOURCE.slice(6, 15).join('\n')}\n`,
    )
    expect(await run('openplc library source IHmiElement')).toBe(
      `Library standard-widgets, file widgets.st:\n${WIDGETS_SOURCE.slice(0, 5).join('\n')}\n`,
    )
    expect(await run('openplc library source HmiGauge')).toBe(
      `Library standard-widgets, file widgets.st:\n${WIDGETS_SOURCE.slice(16, 24).join('\n')}\n`,
    )
    expect(await run('openplc library source HMI_Clear')).toBe(
      `Library standard-widgets, file widgets.st:\n${WIDGETS_SOURCE.slice(25, 30).join('\n')}\n`,
    )
  })

  it('points a name the library does not list, but its source defines, to the source command', async () => {
    const result = await shell.run('openplc library show HmiGauge RAMP')
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain('RAMP (function block)\nLibrary: extras\n')
    expect(result.stderr).toBe(
      "openplc: no library lists a block named 'HmiGauge', but the source of library standard-widgets defines it; read it: openplc library source HmiGauge\n",
    )
  })

  it('suggests a contained name only when it is at least half as long as the typed name', async () => {
    const long = await shell.run('openplc library show HmiPanelAINX')
    expect(long.stderr).toBe(
      "openplc: no library block named 'HmiPanelAINX'; find a block by what it does: openplc library search <words>\n",
    )
    expect((await shell.run('openplc library show XX_RAMP')).stderr).toContain('close names: RAMP (extras);')
  })
})

describe('a block name in two libraries', () => {
  beforeEach(() => {
    const actions = store.getState().libraryActions
    const real = (name: string) => ({ definition: 'base-type' as const, value: name })
    actions.setSystemLibraries([
      library('iec-std-functions', [
        block('ROUND', {
          type: 'function',
          category: 'Numerical',
          variables: [
            { name: 'IN', class: 'input', type: real('ANY_REAL') },
            { name: 'OUT', class: 'output', type: real('ANY_REAL') },
          ],
        }),
      ]),
      library('oscat-basic', [
        block('ROUND', {
          type: 'function',
          category: 'Mathematical',
          documentation: 'this function rounds a real down to n digits behind the comma.',
          variables: [
            { name: 'IN', class: 'input', type: real('REAL') },
            { name: 'N', class: 'input', type: real('INT') },
            { name: 'OUT', class: 'output', type: real('REAL') },
          ],
        }),
      ]),
    ])
    actions.setBundledLibraryNames(['iec-std-functions', 'oscat-basic'])
    actions.setLibrarySources({
      'oscat-basic': [
        {
          fileName: 'ROUND.st',
          source: 'FUNCTION ROUND : REAL\nVAR_INPUT\n\tin : REAL;\n\tN : INT;\nEND_VAR\nEND_FUNCTION\n',
        },
      ],
    })
  })

  it('shows every block of that name, each under its library, with a note that the name is in both', async () => {
    const out = await run('openplc library show round')
    expect(out).toBe(
      [
        'ROUND is in 2 libraries (iec-std-functions, oscat-basic); each follows under its library.',
        'From library iec-std-functions:',
        'ROUND (function)',
        'Library: iec-std-functions',
        'Category: Numerical',
        'Description: none',
        'Declaration:',
        'FUNCTION ROUND : ANY_REAL',
        '  VAR_INPUT',
        '    IN : ANY_REAL;',
        '  END_VAR',
        'END_FUNCTION',
        '',
        'From library oscat-basic:',
        'ROUND (function)',
        'Library: oscat-basic',
        'Category: Mathematical',
        'Description:',
        'this function rounds a real down to n digits behind the comma.',
        'Declaration:',
        'FUNCTION ROUND : REAL',
        '  VAR_INPUT',
        '    IN : REAL;',
        '    N : INT;',
        '  END_VAR',
        'END_FUNCTION',
        '',
      ].join('\n'),
    )
  })

  it('prints the source of every library that ships one, and says which one does not', async () => {
    expect(await run('openplc library source ROUND')).toBe(
      [
        'ROUND is in 2 libraries (iec-std-functions, oscat-basic); each follows under its library.',
        'library iec-std-functions ships no source; the pins and description of ROUND: openplc library show ROUND',
        '',
        'Library oscat-basic, file ROUND.st:',
        'FUNCTION ROUND : REAL',
        'VAR_INPUT',
        '\tin : REAL;',
        '\tN : INT;',
        'END_VAR',
        'END_FUNCTION',
        '',
      ].join('\n'),
    )
    store.getState().libraryActions.setLibrarySources({})
    const none = await shell.run('openplc library source ROUND')
    expect(none.exitCode).toBe(1)
    expect(none.stderr).toBe(
      [
        'openplc: library iec-std-functions ships no source; the pins and description of ROUND: openplc library show ROUND',
        'openplc: library oscat-basic ships no source; the pins and description of ROUND: openplc library show ROUND',
        '',
      ].join('\n'),
    )
  })
})

describe('openplc library types', () => {
  it('prints the structures and enumerations of a library, or one of them', async () => {
    expect(await run('openplc library types oscat-basic')).toBe(
      'TYPE POINT :\n  STRUCT\n    X : REAL;\n  END_STRUCT\nEND_TYPE\n\nTYPE MODE : (OFF := 0, ON := 1);\nEND_TYPE\n',
    )
    expect(await run('openplc library types OSCAT-BASIC mode')).toBe('TYPE MODE : (OFF := 0, ON := 1);\nEND_TYPE\n')
    expect(await run('openplc library types oscat-basic Point')).toBe(
      'TYPE POINT :\n  STRUCT\n    X : REAL;\n  END_STRUCT\nEND_TYPE\n',
    )
    expect(await run('openplc library types extras')).toBe('extras declares no structures or enumerations\n')
  })

  it('refuses an unknown type or library, and reports usage', async () => {
    const type = await shell.run('openplc library types oscat-basic NOPE')
    expect(type.exitCode).toBe(1)
    expect(type.stderr).toBe("openplc: oscat-basic declares no type 'NOPE'; its types: POINT, MODE\n")
    expect((await shell.run('openplc library types nope')).stderr).toContain("no installed library 'nope'")
    const usage = await shell.run('openplc library types')
    expect(usage.exitCode).toBe(2)
    expect(usage.stderr).toContain('usage: openplc library types <library> [<Type>]')
    expect((await shell.run('openplc library types a b c')).exitCode).toBe(2)
  })
})
