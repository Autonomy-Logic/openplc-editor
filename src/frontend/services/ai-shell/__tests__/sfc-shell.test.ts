// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { createSfcBlock } from '@root/frontend/store/slices/sfc/create-block'
import { createTestStore } from '@root/frontend/store/testing'
import { isSfcChart } from '@root/middleware/shared/utils/sfc-layout/model'
import { parseSfcChart, printSfcChart } from '@root/middleware/shared/utils/sfc-layout/text'

import { applyPouText, listProjectFiles } from '../../save-actions'
import { agentShellSession, AgentShellSession, endAgentShellSession } from '../session'

const CHART_PATH = 'pous/programs/Seq/Seq.sfc'
const BLOCK_PATH = 'pous/programs/Seq/Count.st'

const DECLARATIONS = [
  '  VAR',
  '    Start : SFC_STEP := (_X := TRUE, _FIRST := TRUE);',
  '    Run : SFC_STEP;',
  '    _Count : SFC_ACTION;',
  '    Lamp : BOOL;',
  '    Pump : BOOL;',
  '    Hold : BOOL;',
  '    Cycles : DINT;',
  '  END_VAR',
]

const CHART = [
  'INITIAL_STEP Start',
  '  N Lamp',
  'TRANSITION := Start.T > T#3s;',
  'STEP Run',
  '  N Pump',
  '  N Count()',
  'TRANSITION := Hold;',
  'JUMP Start',
]

const pouFile = (declarations: readonly string[], chart: readonly string[]): string =>
  ['PROGRAM Seq', ...declarations, '', ...chart, '', 'END_PROGRAM'].join('\n')

const BLOCK = ["{attribute 'sfc_parent' := 'Seq'}", 'ACTION Count', '', 'Cycles := Cycles + 1;', '', 'END_ACTION'].join(
  '\n',
)

let store: OpenPLCStore
let session: AgentShellSession

async function run(command: string) {
  const result = await session.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result
}

const write = (path: string, content: string) => session.run(`cat > ${path} <<'EOF'\n${content}\nEOF`)

/** The chart of `name` in `target`, as text. */
function chartOf(target: OpenPLCStore, name = 'Seq'): string {
  const value = target.getState().project.data.pous.find((pou) => pou.name === name)?.body.value
  return isSfcChart(value) ? printSfcChart(value) : ''
}

const variablesOf = (target: OpenPLCStore, name = 'Seq'): string[] =>
  (target.getState().project.data.pous.find((pou) => pou.name === name)?.interface?.variables ?? []).map(
    (variable) => `${variable.name}:${variable.type.value}`,
  )

const fileOf = (target: OpenPLCStore, path: string): string | undefined =>
  listProjectFiles(target).find((spec) => spec.path === path)?.content

beforeEach(() => {
  store = createTestStore()
  const state = store.getState()
  expect(state.pouActions.create({ type: 'program', name: 'Seq', language: 'sfc' }).ok).toBe(true)
  expect(createSfcBlock(store.getState(), { kind: 'action', name: 'Count', language: 'st', pou: 'Seq' }).ok).toBe(true)
  expect(createSfcBlock(store.getState(), { kind: 'transition', name: 'Full', language: 'ld', pou: 'Seq' }).ok).toBe(
    true,
  )
  expect(applyPouText(store, 'Seq', pouFile(DECLARATIONS, CHART)).success).toBe(true)
  expect(applyPouText(store, 'Count', BLOCK).success).toBe(true)
  session = agentShellSession(store)
})

afterEach(() => {
  endAgentShellSession(store)
})

describe('reading an SFC POU', () => {
  it('lists the chart and its blocks in the POU folder, and reads them as saved', async () => {
    const listing = await run('ls pous/programs/Seq')
    expect(listing.stdout.split(/\s+/).filter(Boolean).sort()).toEqual(['Count.st', 'Full.ld', 'Seq.sfc'])
    expect((await run(`cat ${CHART_PATH}`)).stdout).toBe(fileOf(store, CHART_PATH))
    expect((await run(`cat ${CHART_PATH}`)).stdout).toContain('TRANSITION := Start.T > T#3s;')
    expect((await run(`cat ${BLOCK_PATH}`)).stdout).toContain('Cycles := Cycles + 1;')
  })
})

describe('editing a chart', () => {
  it('changes a transition on the agent side only, until accepted', async () => {
    await run(`sed -i 's/TRANSITION := Hold;/TRANSITION := Hold AND Cycles > 3;/' ${CHART_PATH}`)
    expect((await run(`cat ${CHART_PATH}`)).stdout).toContain('TRANSITION := Hold AND Cycles > 3;')
    expect(chartOf(store)).toContain('TRANSITION := Hold;')
    expect(await session.acceptAll()).toBe(true)
    expect(chartOf(store)).toContain('TRANSITION := Hold AND Cycles > 3;')
  })

  it('declares the runtime variable of a new step and of a new latched variable action', async () => {
    const chart = [...CHART.slice(0, 6), 'TRANSITION := Hold;', 'STEP Drain', '  S Pump', 'TRANSITION := NOT Hold;']
    const result = await write(CHART_PATH, pouFile(DECLARATIONS, [...chart, 'JUMP Start']))
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toContain('declared the chart')
    expect(result.stderr).toContain('Drain : SFC_STEP')
    expect(result.stderr).toContain('_Pump : SFC_ACTION')
    const file = (await run(`cat ${CHART_PATH}`)).stdout
    expect(file).toMatch(/Drain : SFC_STEP;/)
    expect(file).toContain('STEP Drain')
    await session.acceptAll()
    expect(variablesOf(store)).toContain('Drain:SFC_STEP')
  })

  it('keeps runtime variables left out where they are, with the same file as the chart editor makes', async () => {
    const cases: Array<{ chart: string[]; declarations: string[] }> = [
      // The row that calls the block goes; the block stays, so its variable stays in its place.
      {
        chart: CHART.filter((line) => !line.includes('Count()')),
        declarations: DECLARATIONS.filter((l) => !l.includes('_Count')),
      },
      // Another initial step, every runtime declaration left out.
      {
        chart: CHART.map((line) =>
          line.replace('INITIAL_STEP Start', 'STEP Start').replace('STEP Run', 'INITIAL_STEP Run'),
        ),
        declarations: DECLARATIONS.filter((line) => !line.includes('SFC_')),
      },
    ]
    for (const { chart, declarations } of cases) {
      const gui = createTestStore()
      gui.setState({
        project: structuredClone(store.getState().project),
        sfcBlocks: structuredClone(store.getState().sfcBlocks),
      })
      gui
        .getState()
        .projectActions.updatePou({ name: 'Seq', content: { language: 'sfc', value: parseSfcChart(chart.join('\n')) } })
      const result = await write(CHART_PATH, pouFile(declarations, chart))
      expect(result.exitCode).toBe(0)
      expect(result.stderr).toBe('')
      expect((await run(`cat ${CHART_PATH}`)).stdout).toBe(fileOf(gui, CHART_PATH))
      await session.rejectAll()
    }
  })

  it('drops the runtime variable of a removed step, as the chart editor does', async () => {
    const declarations = DECLARATIONS.filter((line) => !line.includes('Run :'))
    const chart = ['INITIAL_STEP Start', '  N Lamp', '  N Count()', 'TRANSITION := Hold;', 'JUMP Start']
    expect((await write(CHART_PATH, pouFile(declarations, chart))).exitCode).toBe(0)
    await session.acceptAll()
    expect(variablesOf(store)).not.toContain('Run:SFC_STEP')
    expect(variablesOf(store)).toContain('Start:SFC_STEP')
  })

  it('adds an alternative branch', async () => {
    const chart = [
      ...CHART.slice(0, 6),
      'ALTERNATIVE',
      '  BRANCH',
      '    TRANSITION := Hold;',
      '    JUMP Start',
      '  BRANCH',
      '    TRANSITION := Cycles > 10;',
      '    STEP Done',
      '    TRANSITION := NOT Hold;',
      'END_ALTERNATIVE',
      'JUMP Start',
    ]
    expect((await write(CHART_PATH, pouFile(DECLARATIONS, chart))).exitCode).toBe(0)
    await session.acceptAll()
    expect(chartOf(store)).toContain('ALTERNATIVE\n  BRANCH\n    TRANSITION := Hold;\n    JUMP Start')
    expect(variablesOf(store)).toContain('Done:SFC_STEP')
  })

  it('keeps comments inside inline code and conditions', async () => {
    const chart = [
      'INITIAL_STEP Start',
      '  N Lamp',
      '  P { Cycles := 0; (* restart the count *) }',
      'TRANSITION := Start.T > T#3s (* settle time *);',
      ...CHART.slice(3),
    ]
    expect((await write(CHART_PATH, pouFile(DECLARATIONS, chart))).exitCode).toBe(0)
    const file = (await run(`cat ${CHART_PATH}`)).stdout
    expect(file).toContain('P { Cycles := 0; (* restart the count *) }')
    expect(file).toContain('(* settle time *)')
  })

  it('is reviewed under its POU, and the chart and its block are accepted one file at a time', async () => {
    await run(`sed -i 's/TRANSITION := Hold;/TRANSITION := Hold OR Cycles > 9;/' ${CHART_PATH}`)
    await run(`sed -i 's/Cycles + 1/Cycles + 3/' ${BLOCK_PATH}`)
    const review = session.reviewOf('Seq')
    expect(review?.path).toBe(CHART_PATH)
    expect(review?.language).toBe('sfc')
    expect([...(review?.sfc?.marks.values() ?? [])]).toEqual(['modified'])
    expect([...(review?.sfc?.before.values() ?? [])]).toEqual(['TRANSITION := Hold;'])
    expect(session.reviewOf('Count')?.path).toBe(BLOCK_PATH)
    expect(await session.acceptFile(BLOCK_PATH)).toBe(true)
    expect(fileOf(store, BLOCK_PATH)).toContain('Cycles + 3')
    expect(chartOf(store)).not.toContain('Cycles > 9')
    expect(await session.acceptFile(CHART_PATH)).toBe(true)
    expect(chartOf(store)).toContain('TRANSITION := Hold OR Cycles > 9;')
  })

  it('is rejected with the project unchanged', async () => {
    const before = fileOf(store, CHART_PATH)
    await run(`sed -i 's/N Pump/N Lamp/' ${CHART_PATH}`)
    expect(await session.rejectAll()).toBe(true)
    expect(fileOf(store, CHART_PATH)).toBe(before)
    expect((await run(`cat ${CHART_PATH}`)).stdout).toBe(before)
  })
})

describe('refusing a chart', () => {
  const refusal = async (chart: readonly string[], declarations: readonly string[] = DECLARATIONS) => {
    const before = (await run(`cat ${CHART_PATH}`)).stdout
    const result = await write(CHART_PATH, pouFile(declarations, chart))
    expect(result.exitCode).toBe(1)
    expect((await run(`cat ${CHART_PATH}`)).stdout).toBe(before)
    return result.stderr
  }
  // The chart starts on line 12 of the file: the header, nine declaration lines, a blank line.
  const at = (index: number) => `line ${12 + index}`

  it('names the line and column of a parse error', async () => {
    const chart = [...CHART]
    chart[3] = 'STEP Run Extra'
    expect(await refusal(chart)).toContain(`${at(3)}, column 10: unexpected text at the end of the line`)
  })

  it('names the line of a jump to a step the chart lacks', async () => {
    const stderr = await refusal([...CHART.slice(0, 7), 'JUMP Begin'])
    expect(stderr).toContain(`${at(6)}: A jump names the step 'Begin', which is not in the chart.`)
  })

  it('names a step declared twice', async () => {
    const chart = [...CHART.slice(0, 7), 'STEP Run', 'TRANSITION := TRUE;', 'JUMP Start']
    expect(await refusal(chart)).toContain(`${at(7)}: Step 'Run' appears more than once.`)
  })

  it('names a block call the POU has no block for, and a block called as a variable', async () => {
    const chart = [...CHART]
    chart[5] = '  N Fill()'
    chart[6] = 'TRANSITION Ready()'
    const stderr = await refusal(chart)
    expect(stderr).toContain(`${at(5)}: Fill() is not an action block of this POU; create it with openplc sfc action`)
    expect(stderr).toContain(`${at(6)}: Ready() is not a transition block of this POU`)
    chart[5] = '  N Count'
    chart[6] = 'TRANSITION Count()'
    const other = await refusal(chart)
    expect(other).toContain(`${at(5)}: Count is an action block: write Count()`)
    expect(other).toContain('Count() is not a transition block of this POU (Count is an action block)')
  })

  it('refuses any change to the runtime variables the editor derives from the chart', async () => {
    const managed = 'the editor declares the SFC_STEP and SFC_ACTION variables from the chart'
    const retyped = DECLARATIONS.map((line) => (line.includes('Run :') ? '    Run : BOOL;' : line))
    expect(await refusal(CHART, retyped)).toContain('"Run" is the variable of step Run and stays SFC_STEP')
    const added = [...DECLARATIONS.slice(0, -1), '    Extra : SFC_STEP;', '  END_VAR']
    const addedStderr = await refusal(CHART, added)
    expect(addedStderr).toContain('"Extra : SFC_STEP" is not a step or action of the chart')
    expect(addedStderr).toContain(managed)
    const initial = DECLARATIONS.map((line) => (line.includes('Run :') ? '    Run : SFC_STEP := (_X := TRUE);' : line))
    expect(await refusal(CHART, initial)).toContain('"Run" is the variable of step Run and has no initial value')
    const renamed = CHART.map((line) => line.replace('STEP Run', 'STEP Running'))
    expect(await refusal(renamed)).toContain('"Run : SFC_STEP" is not a step or action of the chart')
    const action = DECLARATIONS.map((line) => (line.includes('_Count :') ? '    _Count : SFC_STEP;' : line))
    expect(await refusal(CHART, action)).toContain('"_Count" is an action variable of the chart and stays SFC_ACTION')
  })

  it('refuses a comment between chart elements', async () => {
    const chart = [...CHART.slice(0, 3), '(* now run *)', ...CHART.slice(3)]
    expect(await refusal(chart)).toContain(`${at(3)}, column 1: a comment between chart elements`)
  })

  it('refuses a file that declares another POU', async () => {
    const before = (await run(`cat ${CHART_PATH}`)).stdout
    const result = await write(CHART_PATH, before.replace('PROGRAM Seq', 'PROGRAM Other').trimEnd())
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('the file declares Other, not Seq')
  })
})

describe('editing a block', () => {
  it('changes an ST action block and accepts it', async () => {
    await run(`sed -i 's/Cycles + 1/Cycles + 2/' ${BLOCK_PATH}`)
    expect(fileOf(store, BLOCK_PATH)).toContain('Cycles + 1')
    await session.acceptAll()
    expect(fileOf(store, BLOCK_PATH)).toContain('Cycles := Cycles + 2;')
  })

  it('refuses a wrong parent, a wrong kind, another name and a comment after the end', async () => {
    const cases: Array<[string, string]> = [
      [BLOCK.replace("'Seq'", "'Main'"), 'Count belongs to Seq, not Main'],
      [BLOCK.replace(/ACTION/g, 'TRANSITION'), 'Count is an action block: its file declares ACTION'],
      [BLOCK.replace('ACTION Count', 'ACTION Counter'), 'the file declares Counter, not Count'],
      [BLOCK.replace("{attribute 'sfc_parent' := 'Seq'}\n", ''), "must start with {attribute 'sfc_parent' := 'Seq'}"],
      [`${BLOCK}\n(* done *)`, 'line 7: a comment after END_ACTION is not kept'],
      [`${BLOCK}\nCycles := 0;`, 'line 6: nothing can follow END_ACTION'],
    ]
    for (const [content, reason] of cases) {
      const result = await write(BLOCK_PATH, content)
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain(reason)
    }
    expect((await run(`cat ${BLOCK_PATH}`)).stdout).toBe(BLOCK)
  })

  it('reads a Ladder block in its text form and refuses text that is not Ladder', async () => {
    expect((await run('cat pous/programs/Seq/Full.ld')).stdout).toBe(
      "{attribute 'sfc_parent' := 'Seq'}\nTRANSITION Full\n\n\n\nEND_TRANSITION",
    )
    const result = await session.run('echo x >> pous/programs/Seq/Full.ld')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('line 6: nothing can follow END_TRANSITION')
  })
})
