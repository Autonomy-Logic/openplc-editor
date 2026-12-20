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

    expect(st).toContain('    Idle : SFC_STEP := (_X := TRUE);\n    Filling : SFC_STEP;')
    // An action block always has its SFC_ACTION; a variable gets one only when its qualifiers need memory.
    expect(st).toContain('    _RunLoop : SFC_ACTION;\n    _Pulse : SFC_ACTION;')
    expect(st).not.toContain('_Heater')

    const order = ['(* Steps *)', '(* Entry actions *)', '(* Actions *)', '(* Transitions *)'].map((title) =>
      st.indexOf(title),
    )
    expect(order.every((position) => position >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)

    expect(st).toContain('  IF Filling._FIRST THEN\n    Count := Count + 1;\n  END_IF;')
    expect(st).toContain('  Valve := Filling.X;')
    expect(st).toContain('  IF Filling.X THEN\n    Heater := TRUE;\n  END_IF;\n  IF Idle.X THEN\n    Heater := FALSE;')
    expect(st).toContain('  Slow := (Mixing.X AND Mixing.T >= T#2s);')
    expect(st).toContain('  _Pulse._X := Heating._FIRST;')
    expect(st).toContain('  IF _RunLoop.X THEN\n    RunLoop();\n  END_IF;')

    // Divergence enters every line; the convergence needs both last steps and tries the lines left to right.
    expect(st).toContain(
      '    IF (Full) THEN\n      Filling._X := FALSE;\n      Mixing._X := TRUE;\n      Heating._X := TRUE;',
    )
    expect(st).toContain(
      [
        '  IF Mixing.X AND Heating.X THEN',
        '    IF Ready() THEN',
        '      Mixing._X := FALSE;',
        '      Heating._X := FALSE;',
        '      Idle._X := TRUE;',
        '    ELSIF (Fault) THEN',
        '      Mixing._X := FALSE;',
        '      Heating._X := FALSE;',
        '      Filling._X := TRUE;',
        '    END_IF;',
        '  END_IF;',
      ].join('\n'),
    )

    // Blocks follow their POU under the attribute naming it, and are not emitted as POUs of their own.
    expect(st).toContain("{attribute 'sfc_parent' := 'Mixer'}\nACTION RunLoop\n  Valve := NOT Valve;\nEND_ACTION")
    expect(st).toContain(
      "{attribute 'sfc_parent' := 'Mixer'}\nTRANSITION Ready\n  Ready := Mixing.T >= T#1s;\nEND_TRANSITION",
    )
    expect(st).not.toMatch(/FUNCTION(_BLOCK)? (RunLoop|Ready)/)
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
