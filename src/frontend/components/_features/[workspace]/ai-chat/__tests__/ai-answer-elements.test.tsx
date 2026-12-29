import { cleanup, fireEvent, render, screen } from '@testing-library/react'

import { AnswerImage, AnswerLink } from '../ai-answer-elements'

afterEach(cleanup)

describe('an image in the agent answer', () => {
  it('is not loaded: its text and address show instead', () => {
    const { container } = render(<AnswerImage src='https://host.example/pixel.png?d=secret' alt='the wiring' />)
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toBe('[image: the wiring] https://host.example/pixel.png?d=secret')
  })

  it('is no image element whatever its address is', () => {
    const { container } = render(
      <>
        <AnswerImage src='data:image/png;base64,AAAA' />
        <AnswerImage alt='nothing' />
      </>,
    )
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toBe('[image] data:image/png;base64,AAAA[image: nothing]')
  })
})

describe('a link in the agent answer', () => {
  it('opens outside the editor, never in its window', () => {
    const opened: string[] = []
    render(
      <AnswerLink href='https://docs.example/page' onOpenLink={(url) => opened.push(url)}>
        the manual
      </AnswerLink>,
    )
    const link = screen.getByRole('link', { name: 'the manual' })
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toBe('noopener noreferrer')
    expect(link.className).toContain('cursor-pointer')
    expect(fireEvent.click(link)).toBe(false)
    expect(opened).toEqual(['https://docs.example/page'])
  })

  it.each(['mailto:someone@example.com', 'javascript:alert(1)', 'file:///etc/passwd', '/relative', ''])(
    'shows %s as plain text',
    (href) => {
      const opened: string[] = []
      render(
        <AnswerLink href={href} onOpenLink={(url) => opened.push(url)}>
          label
        </AnswerLink>,
      )
      expect(screen.queryByRole('link')).toBeNull()
      fireEvent.click(screen.getByText('label'))
      expect(opened).toEqual([])
    },
  )
})
