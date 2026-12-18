import type { PLCProjectCertificate } from '@root/backend/shared/types/PLC/open-plc'

import { PLANT_CA_2026, readCompiledCertTable } from '../../__tests__/fixtures/project-certificates'
import { generateProjectCertTable } from '../generate-project-cert-table'

describe('AS-ED-03: the Runtime v4 certificate table re-checks the list before generating', () => {
  it('writes the table with the entry "plant-ca", as strong C definitions a program linked with the weak default reads', () => {
    const source = generateProjectCertTable([{ name: 'plant-ca', pem: PLANT_CA_2026 }])

    expect(source).not.toBeNull()
    expect(readCompiledCertTable(source ?? '')).toEqual([{ name: 'plant-ca', pem: PLANT_CA_2026 }])
  })

  it('stops on an entry named ca1";}static int x=0;/*AS-ED-03*/, naming the entry and the field "name", and writes no table', () => {
    const list: PLCProjectCertificate[] = [
      { name: 'plant-ca', pem: PLANT_CA_2026 },
      { name: 'ca1";}static int x=0;/*AS-ED-03*/', pem: PLANT_CA_2026 },
    ]

    let source: string | null = null
    let refusal = ''
    try {
      source = generateProjectCertTable(list)
    } catch (error) {
      refusal = error instanceof Error ? error.message : String(error)
    }

    expect(source).toBeNull()
    expect(refusal).toBe(
      'certificate entry 2, field "name": the name breaks the naming rule (1 to 64 letters, digits, underscores, hyphens and dots).',
    )
  })
})
