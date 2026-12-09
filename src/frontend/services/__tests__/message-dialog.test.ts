import type { OpenPLCStore } from '../../store'
import { createTestStore } from '../../store/testing'
import { showDeviceDialog } from '../device-link-resolution'
import { openMessageDialogWhenFree } from '../message-dialog'

type DialogData = { title: string; onResponse?: (index: number) => void }

let store: OpenPLCStore

const dialog = () => store.getState().modals['debugger-message']
const dialogTitle = () => (dialog()?.data as DialogData | null)?.title
const answer = (index: number) => {
  const onResponse = (dialog()?.data as DialogData | null)?.onResponse
  store.getState().modalActions.closeModal()
  onResponse?.(index)
}

describe('openMessageDialogWhenFree', () => {
  beforeEach(() => {
    store = createTestStore()
  })

  it('opens at once when no message dialog is on screen', () => {
    openMessageDialogWhenFree(store, () => ({ title: 'First' }))

    expect(dialog()?.open).toBe(true)
    expect(dialogTitle()).toBe('First')
  })

  it('waits for the dialog on screen instead of replacing it', () => {
    openMessageDialogWhenFree(store, () => ({ title: 'First' }))
    const build = jest.fn(() => ({ title: 'Second' }))
    openMessageDialogWhenFree(store, build)

    expect(dialogTitle()).toBe('First')
    expect(build).not.toHaveBeenCalled()

    answer(0)

    expect(dialog()?.open).toBe(true)
    expect(dialogTitle()).toBe('Second')
  })

  it('opens waiting dialogs one at a time, in order', () => {
    openMessageDialogWhenFree(store, () => ({ title: 'First' }))
    openMessageDialogWhenFree(store, () => ({ title: 'Second' }))
    openMessageDialogWhenFree(store, () => ({ title: 'Third' }))

    answer(0)
    expect(dialogTitle()).toBe('Second')
    answer(0)
    expect(dialogTitle()).toBe('Third')
  })

  it('opens nothing when the dialog is no longer wanted once the screen is free', () => {
    openMessageDialogWhenFree(store, () => ({ title: 'First' }))
    openMessageDialogWhenFree(store, () => null)

    answer(0)

    expect(dialog()?.open).toBe(false)
  })

  it('does not open a waiting dialog that was cancelled', () => {
    openMessageDialogWhenFree(store, () => ({ title: 'First' }))
    const build = jest.fn(() => ({ title: 'Second' }))
    const cancel = openMessageDialogWhenFree(store, build)

    cancel()
    answer(0)

    expect(build).not.toHaveBeenCalled()
    expect(dialog()?.open).toBe(false)
  })
})

describe('showDeviceDialog', () => {
  beforeEach(() => {
    store = createTestStore()
  })

  it('keeps a notice on screen and still resolves once its own dialog is answered', async () => {
    const dismissed = jest.fn()
    openMessageDialogWhenFree(store, () => ({ title: 'Notice', onResponse: dismissed }))

    const response = showDeviceDialog(store, 'warning', 'Stop PLC', 'The PLC must be stopped.', ['Cancel', 'Stop'])
    expect(dialogTitle()).toBe('Notice')

    answer(1)
    expect(dismissed).toHaveBeenCalledWith(1)
    expect(dialogTitle()).toBe('Stop PLC')

    answer(1)
    await expect(response).resolves.toBe(1)
  })

  it('is not replaced by a notice that arrives while it waits for its answer', async () => {
    const response = showDeviceDialog(store, 'warning', 'Stop PLC', 'The PLC must be stopped.', ['Cancel', 'Stop'])
    openMessageDialogWhenFree(store, () => ({ title: 'Notice' }))

    expect(dialogTitle()).toBe('Stop PLC')

    answer(1)
    await expect(response).resolves.toBe(1)
    expect(dialogTitle()).toBe('Notice')
  })
})
