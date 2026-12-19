import { cleanup, fireEvent, render, screen } from '@testing-library/react'

import { AIChatInput } from '../ai-chat-input'

afterEach(cleanup)

const image = (name = 'image.png'): File => new File([new Uint8Array([1, 2, 3])], name, { type: 'image/png' })

/** Pastes a clipboard holding `text` and `files`; false when the input took the paste for itself. */
function paste(text: string, files: File[]): boolean {
  const input = screen.getByRole('textbox')
  return fireEvent.paste(input, {
    clipboardData: { files, getData: (type: string) => (type === 'text/plain' ? text : '') },
  })
}

const attached = (): string[] =>
  Array.from(screen.queryByLabelText('Attached files')?.querySelectorAll('li span') ?? []).map(
    (item) => item.textContent ?? '',
  )

describe('pasting into the chat input', () => {
  const show = (attachments = true) =>
    render(
      <AIChatInput onSend={() => undefined} onCancel={() => undefined} isLoading={false} attachments={attachments} />,
    )

  it('attaches a pasted picture when the clipboard has no text', () => {
    show()
    expect(paste('', [image()])).toBe(false)
    expect(attached()).toEqual(['pasted-image.png'])
  })

  it('lets text paste as text when a picture of it comes along, and attaches nothing', () => {
    show()
    expect(paste('A1\tB1\nA2\tB2', [image()])).toBe(true)
    expect(attached()).toEqual([])
  })

  it('attaches a copied file that is not a picture, even when the clipboard names it', () => {
    show()
    const file = new File(['a,b'], 'points.csv', { type: 'text/csv' })
    expect(paste('points.csv', [file])).toBe(false)
    expect(attached()).toEqual(['points.csv'])
  })

  it('leaves a paste alone where files cannot be attached', () => {
    show(false)
    expect(paste('', [image()])).toBe(true)
    expect(attached()).toEqual([])
  })
})
