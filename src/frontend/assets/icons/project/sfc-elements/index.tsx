import { ComponentPropsWithoutRef, ReactNode } from 'react'

import type { SfcTool } from '../../../../../middleware/shared/utils/sfc-layout/model'
import { cn } from '../../../../utils/cn'

type SfcIconProps = ComponentPropsWithoutRef<'svg'> & {
  tool: SfcTool
  size?: 'sm' | 'md' | 'lg'
}

const sizeClasses = {
  sm: 'w-5 h-5',
  md: 'w-6 h-6',
  lg: 'w-12 h-12',
}

const STROKE = '#B4D0FE'

const GLYPHS: Record<SfcTool, ReactNode> = {
  step: <rect x='5' y='8.5' width='18' height='11' rx='1' />,
  transition: (
    <>
      <path d='M14 8.5v11' />
      <path d='M5 14h18' strokeWidth='4.5' />
    </>
  ),
  action: (
    <>
      <rect x='3.5' y='9' width='7' height='10' />
      <rect x='10.5' y='9' width='14' height='10' />
    </>
  ),
  alternative: (
    <>
      <path d='M14 3v6M6 9h16M6 9v7M22 9v7' />
      <path d='M3 16h6M19 16h6' strokeWidth='3' />
      <path d='M6 16v8M22 16v8' />
    </>
  ),
  parallel: (
    <>
      <path d='M14 3v5M4 8h20M4 11h20M7 11v4M21 11v4' />
      <rect x='3.5' y='15' width='7' height='6' />
      <rect x='17.5' y='15' width='7' height='6' />
    </>
  ),
  jump: (
    <>
      <path d='M14 4v9' />
      <path d='M8 13h12l-6 10z' fill={STROKE} />
    </>
  ),
}

/** Toolbox and radial menu icon of an SFC element. */
export default function SfcElementIcon({ tool, className, size = 'sm', ...rest }: SfcIconProps) {
  return (
    <svg
      className={cn(sizeClasses[size], className)}
      viewBox='0 0 28 28'
      fill='none'
      stroke={STROKE}
      strokeWidth='1.5'
      strokeLinejoin='round'
      xmlns='http://www.w3.org/2000/svg'
      {...rest}
    >
      {GLYPHS[tool]}
    </svg>
  )
}
