import { createTestStore } from '../../../testing'

describe('SFC blocks slice', () => {
  it('creates a block, refuses the same name in the same POU and removes it', () => {
    const store = createTestStore()
    const { create, remove } = store.getState().sfcBlockActions
    const block = { kind: 'action', name: 'FillTank', language: 'st', pou: 'Sequence' } as const

    expect(create(block).ok).toBe(true)
    expect(create({ ...block, kind: 'transition', name: 'filltank' }).ok).toBe(false)
    expect(create({ ...block, pou: 'Other' }).ok).toBe(true)
    expect(create({ ...block, name: 'sequence' }).ok).toBe(false)

    remove('Sequence', 'FillTank')
    expect(store.getState().sfcBlocks).toEqual([{ ...block, pou: 'Other' }])
  })
})
