import { parseSfcChart } from '../../../../../middleware/shared/utils/sfc-layout/text'
import { transpileToSt } from '../index'
import type { TranspilePou, TranspileProject, TranspileVariable } from '../types'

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
      '  IF (A.X) AND NOT _Lamp._SD THEN\n    _Lamp._SD := TRUE;\n    _Lamp._SD_T := TIME();\n  END_IF;',
    )
    expect(st).toContain('  _Lamp._X := (A.X OR (_Lamp._SD AND TIME() - _Lamp._SD_T >= T#1s)) AND NOT (B.X);')
    expect(st).toContain('  Lamp := _Lamp._X;')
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
    expect(errorsOf('INITIAL_STEP A\nTRANSITION := Go;\nJUMP A\n', ['A'])).toContain(
      'the chart needs "A", already used by another variable',
    )
  })
})
