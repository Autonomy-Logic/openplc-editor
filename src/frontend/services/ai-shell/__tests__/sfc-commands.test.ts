// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { createSfcBlock } from '@root/frontend/store/slices/sfc/create-block'
import { createTestStore } from '@root/frontend/store/testing'

import { listProjectFiles } from '../../save-actions'
import { agentShellSession, AgentShellSession, endAgentShellSession } from '../session'

let store: OpenPLCStore
let session: AgentShellSession

async function run(command: string) {
  const result = await session.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result
}

const write = (path: string, content: string) => session.run(`cat > ${path} <<'EOF'\n${content}\nEOF`)

/** The project's files as saved, by path. */
const filesOf = (target: OpenPLCStore): Record<string, string> =>
  Object.fromEntries(
    listProjectFiles(target)
      .filter((spec) => spec.path.startsWith('pous/'))
      .map((spec) => [spec.path, spec.content]),
  )

beforeEach(() => {
  store = createTestStore()
  session = agentShellSession(store)
})

afterEach(() => {
  endAgentShellSession(store)
})

describe('openplc pou create --language sfc', () => {
  it('creates the SFC POU the create dialog creates, with its initial chart and step variable', async () => {
    expect((await run('openplc pou create Seq --type program --language sfc')).stdout).toBe(
      'Create SFC program Seq (pending review)\n',
    )
    const file = (await run('cat pous/programs/Seq/Seq.sfc')).stdout
    expect(file).toContain('PROGRAM Seq')
    expect(file).toContain('Init : SFC_STEP := (_X := TRUE, _FIRST := TRUE);')
    expect(file).toContain('INITIAL_STEP Init\nTRANSITION := TRUE;\nJUMP Init')
    await session.acceptAll()
    const gui = createTestStore()
    gui.getState().pouActions.create({ type: 'program', name: 'Seq', language: 'sfc' })
    expect(filesOf(store)).toEqual(filesOf(gui))
  })

  it('refuses an SFC function, as the create dialog does', async () => {
    const result = await session.run('openplc pou create Calc --type function --language sfc')
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain('SFC is for programs and function blocks')
  })
})

describe('openplc sfc blocks', () => {
  beforeEach(async () => {
    await run('openplc pou create Seq --type function-block --language sfc')
  })

  it('creates action and transition blocks as the block dialog does', async () => {
    expect((await run('openplc sfc action create Seq FillTank')).stdout).toBe(
      'Create ST action block FillTank in Seq (pending review)\n',
    )
    await run('openplc sfc transition create Seq TankFull --language il')
    const listing = (await run('ls pous/function-blocks/Seq')).stdout.split(/\s+/).filter(Boolean).sort()
    expect(listing).toEqual(['FillTank.st', 'Seq.sfc', 'TankFull.il'])
    expect((await run('cat pous/function-blocks/Seq/FillTank.st')).stdout).toContain(
      "{attribute 'sfc_parent' := 'Seq'}\nACTION FillTank",
    )
    expect((await run('cat pous/function-blocks/Seq/Seq.sfc')).stdout).toContain('_FillTank : SFC_ACTION;')
    await session.acceptAll()

    const gui = createTestStore()
    gui.getState().pouActions.create({ type: 'function-block', name: 'Seq', language: 'sfc' })
    createSfcBlock(gui.getState(), { kind: 'action', name: 'FillTank', language: 'st', pou: 'Seq' })
    createSfcBlock(gui.getState(), { kind: 'transition', name: 'TankFull', language: 'il', pou: 'Seq' })
    expect(filesOf(store)).toEqual(filesOf(gui))
    expect(store.getState().sfcBlocks).toEqual(gui.getState().sfcBlocks)
  })

  it('lets the chart use a new block once it exists', async () => {
    await run('openplc sfc action create Seq FillTank')
    await run('openplc sfc transition create Seq TankFull')
    const chart = [
      'FUNCTION_BLOCK Seq',
      '  VAR',
      '    Init : SFC_STEP := (_X := TRUE, _FIRST := TRUE);',
      '    _FillTank : SFC_ACTION;',
      '  END_VAR',
      '',
      'INITIAL_STEP Init',
      '  N FillTank()',
      'TRANSITION TankFull()',
      'JUMP Init',
      '',
      'END_FUNCTION_BLOCK',
    ].join('\n')
    const result = await write('pous/function-blocks/Seq/Seq.sfc', chart)
    expect(result.stderr).toBe('')
    expect(result.exitCode).toBe(0)
  })

  it('refuses a block in a POU that is not SFC, and a taken name', async () => {
    await run('openplc pou create Main --type program --language st')
    const notSfc = await session.run('openplc sfc action create Main FillTank')
    expect(notSfc.exitCode).toBe(1)
    expect(notSfc.stderr).toContain('Main is not an SFC POU')
    const taken = await session.run('openplc sfc action create Seq Main')
    expect(taken.exitCode).toBe(1)
    const usage = await session.run('openplc sfc action create Seq Drain --language sfc')
    expect(usage.exitCode).toBe(2)
  })

  it('renames a block in its chart too', async () => {
    await run('openplc sfc action create Seq FillTank')
    await write(
      'pous/function-blocks/Seq/Seq.sfc',
      (await run('cat pous/function-blocks/Seq/Seq.sfc')).stdout.replace(
        'INITIAL_STEP Init\n',
        'INITIAL_STEP Init\n  N FillTank()\n',
      ),
    )
    await run('openplc sfc block rename Seq FillTank Filling')
    const chart = (await run('cat pous/function-blocks/Seq/Seq.sfc')).stdout
    expect(chart).toContain('N Filling()')
    expect(chart).toContain('_Filling : SFC_ACTION;')
    expect(chart).not.toContain('FillTank')
    expect((await run('cat pous/function-blocks/Seq/Filling.st')).stdout).toContain('ACTION Filling')
  })

  it('removes a block the chart still calls, as the project tree does, with the same result', async () => {
    await run('openplc sfc action create Seq FillTank')
    const path = 'pous/function-blocks/Seq/Seq.sfc'
    const plain = (await run(`cat ${path}`)).stdout
    expect(
      (await write(path, plain.replace('INITIAL_STEP Init\n', 'INITIAL_STEP Init\n  N FillTank()\n'))).exitCode,
    ).toBe(0)
    await session.acceptAll()
    const gui = createTestStore()
    gui.getState().projectActions.setProject(structuredClone(store.getState().project))
    gui.getState().sfcBlockActions.set(structuredClone(store.getState().sfcBlocks))
    expect(gui.getState().pouActions.delete('FillTank').ok).toBe(true)

    expect((await run('openplc sfc block remove Seq FillTank')).stdout).toContain('pending review')
    expect((await run('ls pous/function-blocks/Seq')).stdout.trim()).toBe('Seq.sfc')
    expect((await run(`cat ${path}`)).stdout).toContain('N FillTank()')
    await session.acceptAll()
    expect(filesOf(store)).toEqual(filesOf(gui))
    expect(store.getState().sfcBlocks).toEqual(gui.getState().sfcBlocks)
    const unknown = await session.run('openplc sfc block remove Seq FillTank')
    expect(unknown.stderr).toContain('Seq has no block FillTank; its blocks: none')
  })

  it('deletes a block with openplc pou delete, and an SFC POU with its blocks', async () => {
    await run('openplc sfc action create Seq FillTank')
    await run('openplc sfc action create Seq Draining')
    expect((await run('openplc pou delete Draining')).stdout).toBe('Delete POU Draining (pending review)\n')
    expect(store.getState().sfcBlocks).toEqual([])
    expect((await run('openplc pou delete Seq')).stdout).toBe(
      'Delete POU Seq with its blocks FillTank (pending review)\n',
    )
    expect((await session.run('ls pous/function-blocks/Seq')).exitCode).not.toBe(0)
    await session.acceptAll()
    expect(store.getState().project.data.pous).toEqual([])
    expect(store.getState().sfcBlocks).toEqual([])
  })

  it('is listed in the help', async () => {
    const help = (await run('openplc help sfc')).stdout
    expect(help).toContain('openplc sfc action create <pou> <name>')
    expect(help).toContain('openplc sfc block remove <pou> <name>')
    expect((await run('openplc help pou')).stdout).toContain('--language st|il|python|cpp|ld|fbd|sfc')
  })
})
