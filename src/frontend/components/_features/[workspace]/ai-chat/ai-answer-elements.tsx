import type { ReactNode } from 'react'

const isWebLink = (href: string): boolean => /^https?:\/\//i.test(href)

type AnswerLinkProps = {
  href?: string
  children?: ReactNode
  /** Opens an http(s) address outside the editor. */
  onOpenLink: (url: string) => void
}

/**
 * A link in the agent's answer. It never navigates the editor: a click hands the address to `onOpenLink`, and
 * anything but an http(s) address shows as plain text.
 */
export const AnswerLink = ({ href, children, onOpenLink }: AnswerLinkProps) => {
  if (!href || !isWebLink(href)) return <span>{children}</span>
  return (
    <a
      href={href}
      target='_blank'
      rel='noopener noreferrer'
      title={href}
      className='cursor-pointer text-brand underline underline-offset-2 hover:text-brand-medium-dark'
      onClick={(event) => {
        event.preventDefault()
        onOpenLink(href)
      }}
    >
      {children}
    </a>
  )
}

/** An image in the agent's answer, shown as its text and address: an answer loads nothing from the network. */
export const AnswerImage = ({ src, alt }: { src?: unknown; alt?: string }) => {
  const address = typeof src === 'string' ? src : ''
  return (
    <span className='text-neutral-500 dark:text-neutral-400'>
      [image{alt ? `: ${alt}` : ''}]{address ? ` ${address}` : ''}
    </span>
  )
}
