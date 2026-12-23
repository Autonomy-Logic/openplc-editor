// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'
import { getAgentConsent, setAgentConsent } from '@root/middleware/shared/ports/agent-consent'

import { agentConsentDialog, registerAgentConsentDialog } from '../agent-consent-dialog'

const REQUEST = { title: 'AI assistant: force a variable', message: 'Force main.Start to TRUE?', confirmLabel: 'Force' }

interface DialogData {
  title: string
  message: string
  buttons: string[]
  primaryButtonIndex: number
  dismissButtonIndex: number
  onResponse: (index: number) => void
}

const isDialogData = (value: unknown): value is DialogData =>
  typeof value === 'object' && value !== null && 'onResponse' in value && 'buttons' in value

function dialogOf(store: OpenPLCStore): DialogData {
  const modal = store.getState().modals['debugger-message']
  if (!modal?.open || !isDialogData(modal.data)) throw new Error('no message dialog is open')
  return modal.data
}

afterEach(() => setAgentConsent(null))

describe('agentConsentDialog', () => {
  it('asks in the message dialog, with Cancel as the default and the dismissal', () => {
    const store = createTestStore()
    void agentConsentDialog(store)(REQUEST)
    const dialog = dialogOf(store)
    expect(dialog.title).toBe(REQUEST.title)
    expect(dialog.message).toBe(REQUEST.message)
    expect(dialog.buttons).toEqual(['Cancel', 'Force'])
    expect(dialog.primaryButtonIndex).toBe(0)
    expect(dialog.dismissButtonIndex).toBe(0)
  })

  it('allows only when the user presses the confirm button', async () => {
    const store = createTestStore()
    const allowed = agentConsentDialog(store)(REQUEST)
    dialogOf(store).onResponse(1)
    expect(await allowed).toBe(true)
    store.getState().modalActions.closeModal()

    const declined = agentConsentDialog(store)(REQUEST)
    dialogOf(store).onResponse(0)
    expect(await declined).toBe(false)
  })

  it('closes the dialog and declines when the request is cancelled; a later confirm does nothing', async () => {
    const store = createTestStore()
    const controller = new AbortController()
    const answer = agentConsentDialog(store)({ ...REQUEST, signal: controller.signal })
    const dialog = dialogOf(store)
    controller.abort()
    expect(await answer).toBe(false)
    expect(store.getState().modals['debugger-message']?.open).toBe(false)
    dialog.onResponse(1)
    expect(await answer).toBe(false)
  })

  it('drops a dialog still waiting behind another when the request is cancelled', async () => {
    const store = createTestStore()
    const other = { type: 'info', title: 'Other', message: '', buttons: ['OK'], onResponse: () => undefined }
    store.getState().modalActions.openModal('debugger-message', other)
    const controller = new AbortController()
    const answer = agentConsentDialog(store)({ ...REQUEST, signal: controller.signal })
    controller.abort()
    expect(await answer).toBe(false)
    expect(store.getState().modals['debugger-message']?.data).toBe(other)
    store.getState().modalActions.closeModal()
    expect(store.getState().modals['debugger-message']?.open).toBe(false)
  })

  it('declines at once a request cancelled before it is asked', async () => {
    const store = createTestStore()
    const controller = new AbortController()
    controller.abort()
    expect(await agentConsentDialog(store)({ ...REQUEST, signal: controller.signal })).toBe(false)
    expect(store.getState().modals['debugger-message']?.open).toBe(false)
  })

  it('registers the dialog as the way the shell asks', () => {
    expect(getAgentConsent()).toBeNull()
    registerAgentConsentDialog(createTestStore())
    expect(getAgentConsent()).not.toBeNull()
  })
})
