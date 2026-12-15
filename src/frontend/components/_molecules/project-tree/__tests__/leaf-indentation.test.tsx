import { render as rtlRender } from '@testing-library/react'
import type { ReactElement } from 'react'

import type { OpenPLCStore } from '../../../../store'
import { createStoreWrapper, createTestStore } from '../../../../store/testing'
import { ProjectTreeLeaf } from '../index'

let store: OpenPLCStore

const render = (ui: ReactElement) => rtlRender(ui, { wrapper: createStoreWrapper(store) })

const row = (container: HTMLElement) => container.querySelector('li')

describe('ProjectTreeLeaf indentation', () => {
  beforeEach(() => {
    store = createTestStore()
  })

  it('indents a leaf that belongs to a branch, so it reads as that branch content', () => {
    const { container } = render(<ProjectTreeLeaf leafLang='devConfig' leafType='device' label='Configuration' />)

    expect(row(container)?.className).toContain('pl-[58px]')
  })

  it('lines a leaf of its own up with the branches, so it does not read as the content of the one above it', () => {
    const { container } = render(
      <ProjectTreeLeaf atRootLevel leafLang='monitoring' leafType='monitoring' label='Monitoring' />,
    )

    expect(row(container)?.className).toContain('pl-[44px]')
    expect(row(container)?.className).not.toContain('pl-[58px]')
  })
})
