import { ComponentProps, ReactNode } from 'react'

import { cn } from '../../../utils/cn'

type SfcBlockIconProps = ComponentProps<'svg'> & {
  size?: 'sm' | 'md' | 'lg'
}

const sizeClasses = {
  sm: 'w-5 h-5',
  md: 'w-6 h-6',
  lg: 'w-12 h-12',
}

const COLOR = '#551DE2'
const SHEET =
  'M3.49992 21.0003V7.00022C3.49992 4.4229 5.58925 2.33356 8.16658 2.33356H15.1666L24.4999 11.6669V21.0003C24.4999 23.5775 22.4106 25.6669 19.8332 25.6669H8.16658C5.58925 25.6669 3.49992 23.5775 3.49992 21.0003Z'
const FOLD = 'M15.1661 7.00022V2.33356L24.4994 11.6669H19.8328C17.2554 11.6669 15.1661 9.57755 15.1661 7.00022Z'

// A sheet with a folded corner, as the language icons of a POU: a block is a file of its chart, not a container.
const icon = (title: string, glyph: ReactNode) => {
  const Icon = ({ className, size = 'sm', ...rest }: SfcBlockIconProps) => (
    <svg
      viewBox='0 0 28 28'
      fill='none'
      xmlns='http://www.w3.org/2000/svg'
      className={cn(sizeClasses[size], className)}
      {...rest}
    >
      <title>{title}</title>
      <path opacity='0.4' d={SHEET} fill={COLOR} />
      <path d={FOLD} fill={COLOR} />
      {glyph}
    </svg>
  )
  return Icon
}

/** An SFC action block: a qualifier cell and a name cell. */
export const SfcActionBlockIcon = icon(
  'Action Block Icon',
  <>
    <rect x='7' y='15.5' width='4.5' height='6' fill={COLOR} />
    <rect x='7' y='15.5' width='14' height='6' stroke={COLOR} strokeWidth='1.5' />
  </>,
)

/** An SFC transition block: the wire and the transition bar. */
export const SfcTransitionBlockIcon = icon(
  'Transition Block Icon',
  <>
    <path d='M14 14v9' stroke={COLOR} strokeWidth='1.5' />
    <path d='M8 18.5h12' stroke={COLOR} strokeWidth='3' />
  </>,
)
