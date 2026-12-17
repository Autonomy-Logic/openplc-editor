import { createStoreWrapper, createTestStore } from '@root/frontend/store/testing'
import type { EtherCATMasterStatus } from '@root/middleware/shared/ports/ethercat-types'
import { render } from '@testing-library/react'

import { EtherCATStats } from '..'

const metrics: EtherCATMasterStatus['metrics'] = {
  cycle_count: 100,
  wkc_error_count: 0,
  avg_cycle_us: 250,
  min_cycle_us: 200,
  max_cycle_us: 400,
  min_exchange_us: 100,
  max_exchange_us: 120,
  avg_period_us: 1000,
  min_period_us: 950,
  max_period_us: 1050,
  avg_latency_us: 20,
  min_latency_us: 10,
  max_latency_us: 40,
  consecutive_wkc_errors: 0,
  recovery_attempts: 0,
}

const renderStats = (masters: EtherCATMasterStatus[]) => {
  const store = createTestStore()
  store.getState().deviceActions.setRuntimeConnectionStatus('connected')
  store.getState().deviceActions.setEthercatStatus({ masters })
  return render(<EtherCATStats />, { wrapper: createStoreWrapper(store) })
}

/** Body rows of one stats table, each as the text of its cells. */
const bodyRows = (container: HTMLElement, section: string): string[][] =>
  Array.from(container.querySelectorAll(`#${section} tbody tr`)).map((row) =>
    Array.from(row.querySelectorAll('td')).map((cell) => cell.textContent ?? ''),
  )

describe('EtherCATStats', () => {
  it('shows the state EtherDOG reports under `state`, and a dash for a master that reports none', () => {
    const { container } = renderStats([
      { name: 'bus_a', state: 'OPERATIONAL', slave_count: 0, expected_wkc: 0, slaves: [], metrics },
      { name: 'bus_b', slave_count: 0, expected_wkc: 0, slaves: [], metrics },
    ])
    expect(bodyRows(container, 'ethercat-stats-section').map((row) => row.slice(0, 2))).toEqual([
      ['bus_a', 'OPERATIONAL'],
      ['bus_b', '—'],
    ])
    expect(container.querySelector('#ethercat-slaves-section')).toBeNull()
  })

  it('lists every reported slave with its state, AL status code and error count', () => {
    const { container } = renderStats([
      {
        name: 'bus_a',
        state: 'OPERATIONAL',
        slave_count: 2,
        expected_wkc: 3,
        slaves: [
          { position: 1, name: 'Coupler', state: 'OP', al_status_code: 0, error_count: 0, has_error: false },
          { position: 2, name: 'Drive', state: 'SAFE-OP+ERR', al_status_code: 0x1b, error_count: 3, has_error: true },
        ],
        metrics,
      },
    ])
    expect(bodyRows(container, 'ethercat-slaves-section')).toEqual([
      ['bus_a', '1', 'Coupler', 'OP', '—', '0'],
      ['bus_a', '2', 'Drive', 'SAFE-OP+ERR', '0x001B', '3'],
    ])
  })
})
