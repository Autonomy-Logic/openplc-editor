import { createTestStore } from '../../../testing'
import { createSfcBlock } from '../create-block'

describe('createSfcBlock', () => {
  it('creates an action block as a function block of its language, out of the library, owned by the chart', () => {
    const store = createTestStore()
    store.getState().pouActions.create({ type: 'program', name: 'Seq', language: 'sfc' })
    const result = createSfcBlock(store.getState(), { kind: 'action', name: 'FillTank', language: 'st', pou: 'Seq' })
    expect(result.ok).toBe(true)
    const state = store.getState()
    const pou = state.project.data.pous.find((candidate) => candidate.name === 'FillTank')
    expect(pou?.pouType).toBe('function-block')
    expect(pou?.body.language).toBe('st')
    expect(state.libraries.user.some((library) => library.name === 'FillTank')).toBe(false)
    expect(state.sfcBlocks).toEqual([{ kind: 'action', name: 'FillTank', language: 'st', pou: 'Seq' }])
  })

  it('creates a transition block as a function', () => {
    const store = createTestStore()
    store.getState().pouActions.create({ type: 'function-block', name: 'Seq', language: 'sfc' })
    expect(createSfcBlock(store.getState(), { kind: 'transition', name: 'Full', language: 'il', pou: 'Seq' }).ok).toBe(
      true,
    )
    expect(store.getState().project.data.pous.find((candidate) => candidate.name === 'Full')?.pouType).toBe('function')
  })

  it('refuses a POU that is not SFC, a missing POU, a bad name and a taken name', () => {
    const store = createTestStore()
    store.getState().pouActions.create({ type: 'program', name: 'Main', language: 'st' })
    store.getState().pouActions.create({ type: 'program', name: 'Seq', language: 'sfc' })
    const create = (name: string, pou: string) =>
      createSfcBlock(store.getState(), { kind: 'action', name, language: 'st', pou })
    expect(create('FillTank', 'Main')).toEqual({ ok: false, message: 'Main is not an SFC POU' })
    expect(create('FillTank', 'Nope')).toEqual({ ok: false, message: 'POU Nope does not exist' })
    expect(create('1x', 'Seq').ok).toBe(false)
    expect(create('Main', 'Seq').ok).toBe(false)
    expect(store.getState().sfcBlocks).toEqual([])
  })
})
