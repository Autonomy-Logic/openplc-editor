/** The AI assistant's consent dialog discloses that credentials written in program code reach the AI service. */
import { fireEvent, render, screen } from '@testing-library/react'

import { createStoreWrapper, createTestStore } from '@root/frontend/store/testing'

import { AIConsentModal } from '../ai-consent-modal'

describe('AI consent dialog', () => {
  beforeEach(() => localStorage.clear())

  it('says credentials in program code are sent to the AI service, and records consent to that text', () => {
    const store = createTestStore()
    store.getState().modalActions.openModal('ai-consent', null)
    render(<AIConsentModal />, { wrapper: createStoreWrapper(store) })

    const note = screen.getByTestId('ai-consent-credentials-note').textContent ?? ''
    expect(note).toMatch(/credentials/i)
    expect(note).toMatch(/program code/i)
    expect(note).toMatch(/AI service/i)

    fireEvent.click(screen.getByText('Enable AI'))
    expect(localStorage.getItem('ai-consent-v2')).toBe('accepted')
  })
})
