import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { parseSfcChart } from '../../../../../middleware/shared/utils/sfc-layout/text'
import { loadStrucpp } from '../../../library/strucpp-runtime'
import { transpileToSt } from '../index'
import type { TranspilePou, TranspileProject, TranspileVariable } from '../types'
import type { RFEdge, RFNode } from '../walker/types'

const bool = (name: string): TranspileVariable => ({
  name,
  type: { definition: 'base-type', value: 'BOOL' },
  class: 'local',
})

function sfcPou(chart: string, variables: string[] = []): TranspilePou {
  return {
    name: 'Mixer',
    pouType: 'program',
    interface: { variables: variables.map(bool) },
    body: { language: 'sfc', value: parseSfcChart(chart) },
  }
}

function block(name: string, kind: 'action' | 'transition', value: string): TranspilePou {
  return {
    name,
    pouType: kind === 'action' ? 'function-block' : 'function',
    interface: { variables: [], ...(kind === 'transition' ? { returnType: 'BOOL' } : {}) },
    body: { language: 'st', value },
    sfcBlock: { kind, parent: 'Mixer' },
  }
}

function project(...pous: TranspilePou[]): TranspileProject {
  return { dataTypes: [], pous, configuration: { tasks: [], instances: [], globalVariables: [] } }
}

const CHART = `INITIAL_STEP Idle
  R Heater
TRANSITION := Start;
STEP Filling
  N Valve
  S Heater
  ENTRY { Count := Count + 1 }
  S RunLoop()
TRANSITION := Full;
PARALLEL
  BRANCH
    STEP Mixing
      D T#2s Slow
  BRANCH
    STEP Heating
      P Pulse
END_PARALLEL
ALTERNATIVE
  BRANCH
    TRANSITION Ready()
  BRANCH
    TRANSITION := Fault;
    JUMP Filling
END_ALTERNATIVE
JUMP Idle
`

describe('SFC POU emission', () => {
  it('declares the chart variables and emits the cycle in the CODESYS order', () => {
    const result = transpileToSt(
      project(
        sfcPou(CHART, ['Start', 'Full', 'Fault', 'Valve', 'Heater', 'Slow', 'Pulse']),
        block('RunLoop', 'action', 'Valve := NOT Valve;'),
        block('Ready', 'transition', 'Ready := Mixing.T >= T#1s;'),
      ),
    )
    expect(result.errors).toEqual([])
    expect(result.pouNames).toEqual(['Mixer'])
    const st = result.programSt ?? ''

    expect(st).toContain('    Idle : SFC_STEP := (_X := TRUE, _FIRST := TRUE);\n    Filling : SFC_STEP;')
    // SFC_ACTION: always for an action block, for a variable only with stateful qualifiers.
    expect(st).toContain('    _RunLoop : SFC_ACTION;\n    _Pulse : SFC_ACTION;')
    expect(st).not.toContain('_Heater')

    const order = [
      '(* Left steps *)',
      '(* Steps *)',
      '(* Entry actions *)',
      '(* Step times *)',
      '(* Actions *)',
      '(* Transitions *)',
    ].map((title) => st.indexOf(title))
    expect(order.every((position) => position >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)

    expect(st).toContain('  IF Filling._FIRST THEN\n    Count := Count + 1;\n  END_IF;')
    expect(st).toContain('  Valve := Filling.X;')
    expect(st).toContain('  IF Filling.X THEN\n    Heater := TRUE;\n  END_IF;\n  IF Idle.X THEN\n    Heater := FALSE;')
    expect(st).toContain('  Slow := (Mixing.X AND TIME() - Mixing._TQ >= T#2s);')
    expect(st).toContain('  _Pulse._X := Heating._FIRST;')
    // Final call (Q fell) before the active calls.
    const final = st.indexOf('  IF _RunLoop.X AND NOT _RunLoop._X THEN\n    RunLoop();\n  END_IF;')
    const active = st.indexOf('  IF _RunLoop._X THEN\n    RunLoop();\n  END_IF;')
    expect(final).toBeGreaterThan(0)
    expect(active).toBeGreaterThan(final)

    // Parallel divergence activates every line; convergence needs every last step.
    expect(st).toContain(
      '    IF (Full) THEN\n      Filling._X := FALSE;\n      Mixing._X := TRUE;\n      Mixing._T := TIME();\n      Heating._X := TRUE;',
    )
    expect(st).toContain(
      [
        '  IF Mixing.X AND Heating.X THEN',
        '    IF Ready() THEN',
        '      Mixing._X := FALSE;',
        '      Heating._X := FALSE;',
        '      Idle._X := TRUE;',
        '      Idle._T := TIME();',
        '    ELSIF (Fault) THEN',
        '      Mixing._X := FALSE;',
        '      Heating._X := FALSE;',
        '      Filling._X := TRUE;',
        '      Filling._T := TIME();',
        '    END_IF;',
        '  END_IF;',
      ].join('\n'),
    )

    // Blocks follow their POU under sfc_parent, not as separate POUs.
    expect(st).toContain("{attribute 'sfc_parent' := 'Mixer'}\nACTION RunLoop\n  Valve := NOT Valve;\nEND_ACTION")
    expect(st).toContain(
      "{attribute 'sfc_parent' := 'Mixer'}\nTRANSITION Ready\n  Ready := Mixing.T >= T#1s;\nEND_TRANSITION",
    )
    expect(st).not.toMatch(/FUNCTION(_BLOCK)? (RunLoop|Ready)/)
  })

  it('closes code and conditions that end in a line comment on the next line', () => {
    const chart = 'INITIAL_STEP A\n  P { Count := Count + 1 // bump\n  }\nTRANSITION := `Go // why`;\nJUMP A\n'
    const result = transpileToSt(project(sfcPou(chart, ['Go', 'Count'])))
    expect(result.errors).toEqual([])
    const st = result.programSt ?? ''
    expect(st).toContain('    Count := Count + 1 // bump\n    ;\n')
    expect(st).toContain('    IF (Go // why\n    ) THEN')
  })

  it('gives targets that map to the same SFC_ACTION name their own one', () => {
    const chart = 'INITIAL_STEP A\n  SD T#1s s.x\n  SD T#1s s_x\nTRANSITION := Go;\nJUMP A\n'
    const result = transpileToSt(project(sfcPou(chart, ['Go', 's_x'])))
    expect(result.errors).toEqual([])
    const st = result.programSt ?? ''
    expect(st).toContain('    _s_x : SFC_ACTION;')
    expect(st).toContain('    _s_x_2 : SFC_ACTION;')
    expect(st).toContain('  s_x := _s_x._X;')
    expect(st).toContain('  s.x := _s_x_2._X;')
  })

  it('restarts T on a self-loop without entering the step again', () => {
    const result = transpileToSt(
      project(sfcPou('INITIAL_STEP A\n  P { Count := Count + 1; }\nTRANSITION := Go;\nJUMP A\n', ['Go', 'Count'])),
    )
    expect(result.errors).toEqual([])
    const st = result.programSt ?? ''
    expect(st).toContain('    IF (Go) THEN\n      A._X := FALSE;\n      A._X := TRUE;\n      A._T := TIME();')
    // Entry and P key on _FIRST, which a step that stays active never sets.
    expect(st).toContain('  A._FIRST := A._X AND NOT A.X;')
    expect(st).toContain('  IF A._FIRST THEN\n    Count := Count + 1;')
    expect(st).toContain('  IF A._FIRST AND NOT A.X THEN\n    A._T := TIME();')
  })

  it('applies transitions in chart order, so a later one wins on a step both change (CODESYS)', () => {
    const chart = (jumpFirst: boolean) => {
      const jump = '    STEP J\n    TRANSITION := Go;\n    JUMP D2\n'
      const own = '    STEP D2\n    TRANSITION := Go;\n    STEP D3\n    TRANSITION := FALSE;\n    JUMP D3\n'
      return `INITIAL_STEP D0\nTRANSITION := Start;\nPARALLEL\n  BRANCH\n${jumpFirst ? jump : own}  BRANCH\n${jumpFirst ? own : jump}END_PARALLEL\n`
    }
    const transitions = (jumpFirst: boolean): string => {
      const result = transpileToSt(project(sfcPou(chart(jumpFirst), ['Start', 'Go'])))
      expect(result.errors).toEqual([])
      const st = result.programSt ?? ''
      return st.slice(st.indexOf('(* Transitions *)'))
    }
    const jumpGroup = '  IF J.X THEN\n    IF (Go) THEN\n      J._X := FALSE;\n      D2._X := TRUE;'
    const ownGroup = '  IF D2.X THEN\n    IF (Go) THEN\n      D2._X := FALSE;'
    // Jump first: its activation of D2 is cleared by D2's own transition.
    const first = transitions(true)
    expect(first.indexOf(jumpGroup)).toBeGreaterThan(0)
    expect(first.indexOf(jumpGroup)).toBeLessThan(first.indexOf(ownGroup))
    // Jump second: it activates D2 again after D2's transition cleared it.
    const second = transitions(false)
    expect(second.indexOf(ownGroup)).toBeGreaterThan(0)
    expect(second.indexOf(ownGroup)).toBeLessThan(second.indexOf(jumpGroup))
  })

  it('keeps the state of mixed qualifiers in the SFC_ACTION of the variable', () => {
    const result = transpileToSt(
      project(
        sfcPou(
          `INITIAL_STEP A
  N Lamp
  SD T#1s Lamp
TRANSITION := Go;
STEP B
  R Lamp
TRANSITION := Go;
JUMP A
`,
          ['Go', 'Lamp'],
        ),
      ),
    )
    expect(result.errors).toEqual([])
    const st = result.programSt ?? ''
    expect(st).toContain('    _Lamp : SFC_ACTION;')
    expect(st).toContain(
      '  IF A.X AND NOT _Lamp._SD THEN\n    _Lamp._SD := TRUE;\n    _Lamp._SD_T := TIME() + (T#1s);\n  END_IF;',
    )
    expect(st).toContain('  _Lamp._X := (A.X OR (_Lamp._SD AND TIME() >= _Lamp._SD_T)) AND NOT (B.X);')
    expect(st).toContain('  Lamp := _Lamp._X;')
  })

  it('times SD and SL from the step that started them when steps give different times', () => {
    const result = transpileToSt(
      project(
        sfcPou(
          `INITIAL_STEP A
  SD T#200ms Lamp
  SL T#2s Horn
TRANSITION := Go;
STEP B
  R Lamp
  R Horn
TRANSITION := Go;
STEP C
  SD T#50ms Lamp
  SL T#1s Horn
TRANSITION := Go;
JUMP A
`,
          ['Go', 'Lamp', 'Horn'],
        ),
      ),
    )
    expect(result.errors).toEqual([])
    const st = result.programSt ?? ''
    expect(st).toContain(
      '  IF A.X AND NOT _Lamp._SD THEN\n    _Lamp._SD := TRUE;\n    _Lamp._SD_T := TIME() + (T#200ms);',
    )
    expect(st).toContain(
      '  IF C.X AND NOT _Lamp._SD THEN\n    _Lamp._SD := TRUE;\n    _Lamp._SD_T := TIME() + (T#50ms);',
    )
    expect(st).toContain('  _Lamp._X := (_Lamp._SD AND TIME() >= _Lamp._SD_T) AND NOT (B.X);')
    expect(st).toContain('  IF C.X AND NOT _Horn._SL THEN\n    _Horn._SL := TRUE;\n    _Horn._SL_T := TIME() + (T#1s);')
    expect(st).toContain('  _Horn._X := (_Horn._SL AND TIME() < _Horn._SL_T) AND NOT (B.X);')
  })

  it('compiles action and transition blocks written in LD and FBD, their hidden variables on the parent', () => {
    const edge = (source: string, target: string, sourceHandle?: string, targetHandle?: string): RFEdge => ({
      id: `${source}-${target}`,
      source,
      target,
      ...(sourceHandle === undefined ? {} : { sourceHandle, targetHandle }),
    })
    const variable = (id: string, type: 'input-variable' | 'output-variable', name: string, x: number): RFNode => ({
      id,
      type,
      position: { x, y: 0 },
      data: { variant: type, variable: { id: '', name }, executionOrder: 0, numericId: id },
    })
    // LD action: a rising-edge contact, whose R_TRIG instance the parent must declare.
    const ldAction: TranspilePou = {
      ...block('Count', 'action', ''),
      body: {
        language: 'ld',
        value: {
          rungs: [
            {
              reactFlowViewport: [600, 120],
              nodes: [
                { id: 'L', type: 'powerRail', position: { x: 0, y: 30 }, data: { variant: 'left' } },
                {
                  id: 'C',
                  type: 'contact',
                  position: { x: 68, y: 38 },
                  data: { variant: 'risingEdge', variable: { name: 'Go' }, numericId: '7' },
                },
                {
                  id: 'K',
                  type: 'coil',
                  position: { x: 300, y: 38 },
                  data: { variant: 'default', variable: { name: 'Lamp' }, executionOrder: 0, numericId: '8' },
                },
                { id: 'R', type: 'powerRail', position: { x: 500, y: 30 }, data: { variant: 'right' } },
              ],
              edges: [edge('L', 'C'), edge('C', 'K'), edge('K', 'R')],
            },
          ],
        },
      },
    }
    // FBD transition: a TON instance of the parent feeds the result.
    const ton: RFNode = {
      id: 'T',
      type: 'block',
      position: { x: 200, y: 0 },
      data: {
        numericId: '9',
        executionOrder: 0,
        executionControl: false,
        variable: { name: 'Delay' },
        variant: {
          name: 'TON',
          type: 'function-block',
          extensible: false,
          variables: [
            { name: 'IN', class: 'input', type: { definition: 'base-type', value: 'BOOL' } },
            { name: 'PT', class: 'input', type: { definition: 'base-type', value: 'TIME' } },
            { name: 'Q', class: 'output', type: { definition: 'base-type', value: 'BOOL' } },
            { name: 'ET', class: 'output', type: { definition: 'base-type', value: 'TIME' } },
          ],
        },
      },
    }
    const fbdTransition: TranspilePou = {
      ...block('Settled', 'transition', ''),
      body: {
        language: 'fbd',
        value: {
          rung: {
            reactFlowViewport: [800, 300],
            nodes: [
              variable('1', 'input-variable', 'Lamp', 0),
              variable('2', 'input-variable', 'Hold', 0),
              ton,
              variable('3', 'output-variable', 'Settled', 400),
            ],
            edges: [edge('1', 'T', 'output', 'IN'), edge('2', 'T', 'output', 'PT'), edge('T', '3', 'Q', 'input')],
          },
        },
      },
    }
    const parent = sfcPou('INITIAL_STEP A\n  N Count()\nTRANSITION Settled()\nSTEP B\nTRANSITION := Go;\nJUMP A\n', [
      'Go',
      'Lamp',
    ])
    parent.interface.variables.push(
      { name: 'Hold', type: { definition: 'base-type', value: 'TIME' }, class: 'local' },
      { name: 'Delay', type: { definition: 'derived', value: 'TON' }, class: 'local' },
    )
    const ldTwin: TranspilePou = { ...ldAction, name: 'Recount' }
    parent.body = {
      language: 'sfc',
      value: parseSfcChart(
        'INITIAL_STEP A\n  N Count()\n  N Recount()\nTRANSITION Settled()\nSTEP B\nTRANSITION := Go;\nJUMP A\n',
      ),
    }
    const result = transpileToSt(project(parent, ldAction, ldTwin, fbdTransition))
    expect(result.errors).toEqual([])
    const st = result.programSt ?? ''
    expect(st).toContain('    _TMP_R_TRIG7 : R_TRIG;')
    expect(st).toMatch(/ACTION Recount\n[\s\S]*R_TRIG1\(CLK := Go\);[\s\S]*END_ACTION/)
    expect(st).toMatch(/ACTION Count\n[\s\S]*_TMP_R_TRIG7\(CLK := Go\);[\s\S]*END_ACTION/)
    expect(st).toMatch(/TRANSITION Settled\n[\s\S]*Delay\(IN := Lamp, PT := Hold\);[\s\S]*Settled := Delay\.Q;/)

    const libs = join(__dirname, '../../../../../../node_modules/strucpp/libs')
    const strucpp = loadStrucpp()
    const library = (name: string) =>
      strucpp.loadStlibFromString(readFileSync(join(libs, `${name}.stlib`), 'utf8'), name)
    const compiled = strucpp.compile(st, { libraries: [library('iec-std-functions'), library('iec-standard-fb')] })
    expect(compiled.errors.map((error) => error.message)).toEqual([])
  })

  it('reports what keeps a chart from running', () => {
    const errorsOf = (chart: string, variables: string[] = []): string =>
      transpileToSt(project(sfcPou(chart, variables))).errors.join('\n')

    expect(errorsOf('STEP A\nTRANSITION := Go;\nJUMP A\n')).toContain('The chart has no initial step.')
    const twoSteps = parseSfcChart('INITIAL_STEP A\nTRANSITION := Go;\nSTEP B\nTRANSITION := Go;\nJUMP A\n')
    twoSteps.sequence.splice(1, 1)
    expect(
      transpileToSt(project({ ...sfcPou('INITIAL_STEP A\n'), body: { language: 'sfc', value: twoSteps } })).errors.join(
        '\n',
      ),
    ).toContain('do not alternate')
    expect(errorsOf('INITIAL_STEP A\nTRANSITION := Go;\n')).toContain('A transition needs a step or a jump after it.')
    expect(errorsOf('INITIAL_STEP A\nTRANSITION := Go;\nJUMP Nowhere\n')).toContain("names the step 'Nowhere'")
    expect(errorsOf('INITIAL_STEP A\n  S { X := 1; }\nTRANSITION := Go;\nJUMP A\n')).toContain(
      'qualifier S needs an action block',
    )
    expect(errorsOf('INITIAL_STEP A\n  N `Lamp := FALSE; Pump`\nTRANSITION := Go;\nJUMP A\n')).toContain(
      "'Lamp := FALSE; Pump' is not a variable name.",
    )
    expect(errorsOf('INITIAL_STEP A\n  ENTRY Lamp\nTRANSITION := Go;\nJUMP A\n', ['Lamp'])).toContain(
      "Step 'A': an entry action runs code, so it needs inline code or an action block.",
    )
    expect(errorsOf('INITIAL_STEP A\nTRANSITION := Go;\nJUMP A\n', ['A'])).toContain(
      'the chart needs "A", already used by another variable',
    )
  })

  it('runs variable updates and last block calls in one code-point order, then active block calls (CODESYS)', () => {
    const st =
      transpileToSt(
        project(
          sfcPou('INITIAL_STEP S0\nTRANSITION := Go;\nSTEP S1\n  N AFill()\n  N Zed\nTRANSITION := Go;\nJUMP S0\n', [
            'Go',
            'Zed',
          ]),
          block('AFill', 'action', 'Count := Count + 1;'),
        ),
      ).programSt ?? ''
    const last = st.indexOf('IF _AFill.X AND NOT _AFill._X THEN')
    const zed = st.indexOf('Zed := S1.X;')
    const active = st.indexOf('IF _AFill._X THEN')
    expect([last < zed, zed < active]).toEqual([true, true])
  })

  it('declares the global lists its blocks use', () => {
    const chart = sfcPou('INITIAL_STEP A\n  N RunLoop()\nTRANSITION := Go;\nJUMP A\n', ['Go'])
    const loop = block('RunLoop', 'action', 'GVL.Output1 := TRUE;')
    loop.interface.variables.push({ name: 'GVL', type: { definition: 'derived', value: 'GVL_T' }, class: 'external' })
    const result = transpileToSt(project(chart, loop))
    expect(result.errors).toEqual([])
    expect(result.programSt ?? '').toMatch(/VAR_EXTERNAL[\s\S]*GVL : GVL_T;[\s\S]*END_VAR/)
  })
})
