import { render as rtlRender } from '@testing-library/react'
import type { ReactElement } from 'react'

import type { OpenPLCStore } from '../../../../store'
import { createStoreWrapper, createTestStore } from '../../../../store/testing'
import { ProjectTreeLeaf } from '../index'

let store: OpenPLCStore

const render = (ui: ReactElement) => rtlRender(ui, { wrapper: createStoreWrapper(store) })

const optionsTrigger = (container: HTMLElement) => container.querySelector('[aria-haspopup="dialog"]')

describe('ProjectTreeLeaf options menu', () => {
  beforeEach(() => {
    store = createTestStore()
  })

  it('offers the menu on a leaf whose entries act on it', () => {
    const { container } = render(<ProjectTreeLeaf leafLang='fbd' leafType='function-block' label='Taktgeber' />)

    expect(optionsTrigger(container)).not.toBeNull()
  })

  it('hides the menu on the screens it has nothing to offer, as it already does for the device configuration', () => {
    const { container: devConfig } = render(
      <ProjectTreeLeaf leafLang='devConfig' leafType='device' label='Configuration' />,
    )
    const { container: monitoring } = render(
      <ProjectTreeLeaf leafLang='monitoring' leafType='monitoring' label='Monitoring' />,
    )

    expect(optionsTrigger(devConfig)).toBeNull()
    expect(optionsTrigger(monitoring)).toBeNull()
  })
})
