import type { EtherCATMasterStatus, EtherCATRuntimeStatusResponse } from '@root/middleware/shared/ports/ethercat-types'

import { normalizeEthercatStatus } from '../ethercat-status'

const baseMetrics: EtherCATMasterStatus['metrics'] = {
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

describe('normalizeEthercatStatus', () => {
  it('returns an empty array for null', () => {
    expect(normalizeEthercatStatus(null)).toEqual([])
  })

  it('returns an empty array for undefined', () => {
    expect(normalizeEthercatStatus(undefined)).toEqual([])
  })

  it('takes each master state from plugin_state, or from state when the reply has no plugin_state', () => {
    const status: EtherCATRuntimeStatusResponse = {
      masters: [
        { name: 'BusA', state: 'OPERATIONAL', slave_count: 2, expected_wkc: 4, slaves: [], metrics: baseMetrics },
        {
          name: 'BusB',
          plugin_state: 'CONFIGURING',
          state: 'IDLE',
          slave_count: 1,
          expected_wkc: 2,
          slaves: [],
          metrics: baseMetrics,
        },
      ],
    }
    const masters = normalizeEthercatStatus(status)
    expect(masters.map((m) => [m.name, m.plugin_state])).toEqual([
      ['BusA', 'OPERATIONAL'],
      ['BusB', 'CONFIGURING'],
    ])
    expect(masters[0]).toMatchObject({ slave_count: 2, expected_wkc: 4, metrics: baseMetrics })
  })

  it('returns an empty array when masters is empty', () => {
    expect(normalizeEthercatStatus({ masters: [] })).toEqual([])
  })
})
