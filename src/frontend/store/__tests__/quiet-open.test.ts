// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { allowShown, mayShow, withoutOpeningEditors } from '@root/frontend/store/quiet-open'
import type { TabsProps } from '@root/frontend/store/slices/tabs'
import { CreateEditorObjectFromTab } from '@root/frontend/store/slices/tabs/utils'
import { createTestStore } from '@root/frontend/store/testing'

const created =
  (...names: string[]) =>
  (name: string): boolean =>
    names.includes(name)

describe('quiet-open', () => {
  it('lets everything show on a store that is not quiet', () => {
    expect(mayShow({}, 'Anything')).toBe(true)
    expect(mayShow({}, '')).toBe(true)
  })

  it('refuses only what the task created, and only while the task runs', async () => {
    const store = {}
    await withoutOpeningEditors(store, created('New'), () => {
      expect(mayShow(store, 'New')).toBe(false)
      expect(mayShow(store, 'Existing')).toBe(true)
      expect(mayShow(store, '')).toBe(true)
    })
    expect(mayShow(store, 'New')).toBe(true)
  })

  it('shows a created name once it is allowed, as the new name of an open tab', async () => {
    const store = {}
    await withoutOpeningEditors(store, created('Renamed'), () => {
      allowShown(store, 'Renamed')
      expect(mayShow(store, 'Renamed')).toBe(true)
    })
  })

  it('does nothing when a name is allowed on a store that is not quiet', () => {
    const store = {}
    allowShown(store, 'Name')
    expect(mayShow(store, 'Name')).toBe(true)
  })

  it('runs a nested task under the rule of the first, and stays quiet until the first ends', async () => {
    const store = {}
    await withoutOpeningEditors(store, created('New'), async () => {
      await withoutOpeningEditors(store, created('Other'), () => {
        expect(mayShow(store, 'New')).toBe(false)
        expect(mayShow(store, 'Other')).toBe(true)
      })
      expect(mayShow(store, 'New')).toBe(false)
    })
  })

  it('ends the quiet time when the task throws', async () => {
    const store = {}
    await expect(
      withoutOpeningEditors(store, created('New'), () => {
        throw new Error('failed')
      }),
    ).rejects.toThrow('failed')
    expect(mayShow(store, 'New')).toBe(true)
  })

  it('returns what the task returns', async () => {
    expect(await withoutOpeningEditors({}, created(), () => 7)).toBe(7)
    expect(await withoutOpeningEditors({}, created(), () => Promise.resolve('done'))).toBe('done')
  })
})

describe('the tabs and the editor of a quiet store', () => {
  let store: OpenPLCStore

  const open = (name: string): void => {
    const state = store.getState()
    const tab: TabsProps = { name, elementType: { type: 'program', language: 'st' } }
    const model = CreateEditorObjectFromTab(tab)
    state.tabsActions.updateTabs(tab)
    state.editorActions.addModel(model)
    state.tabsActions.setSelectedTab(name)
    state.editorActions.setEditor(model)
  }

  const shown = () => ({
    tabs: store.getState().tabs.map((tab) => tab.name),
    selected: store.getState().selectedTab,
    editor: store.getState().editor.meta.name,
  })

  beforeEach(() => {
    store = createTestStore()
    open('Main')
  })

  it('opens no tab and shows no editor for what the task created', async () => {
    await withoutOpeningEditors(store, created('New'), () => open('New'))
    expect(shown()).toEqual({ tabs: ['Main'], selected: 'Main', editor: 'Main' })
  })

  it('opens the tab the user asks for while the task runs, when it is for something that existed', async () => {
    await withoutOpeningEditors(store, created('New'), () => open('Existing'))
    expect(shown()).toEqual({ tabs: ['Main', 'Existing'], selected: 'Existing', editor: 'Existing' })
  })

  it('shows the empty editor when the user closes the last tab while the task runs', async () => {
    await withoutOpeningEditors(store, created('New'), () => {
      expect(store.getState().sharedWorkspaceActions.forceCloseFile('Main')).toEqual({ success: true })
    })
    expect(store.getState().tabs).toEqual([])
    expect(store.getState().selectedTab).toBe('')
    expect(store.getState().editor).toEqual({ type: 'available', meta: { name: '' } })
  })

  it('keeps an open tab showing under a new name the task gives it', async () => {
    await withoutOpeningEditors(store, created('Renamed'), () => {
      const state = store.getState()
      state.editorActions.updateEditorName('Main', 'Renamed')
      state.tabsActions.updateTabName('Main', 'Renamed')
      state.tabsActions.setSelectedTab('Renamed')
      expect(mayShow(store, 'Renamed')).toBe(true)
    })
    expect(shown()).toEqual({ tabs: ['Renamed'], selected: 'Renamed', editor: 'Renamed' })
  })

  it('does not show the new name of something that had no tab', async () => {
    await withoutOpeningEditors(store, created('Renamed'), () => {
      store.getState().tabsActions.updateTabName('Closed', 'Renamed')
      expect(mayShow(store, 'Renamed')).toBe(false)
    })
  })
})
