import { libraryDataTypeGroups } from '../library-data-types'

describe('libraryDataTypeGroups', () => {
  it('gives one group per library that declares data types, under the name the library shows', () => {
    expect(
      libraryDataTypeGroups([
        { name: 'iec-standard-fb', displayName: 'Standard Function Blocks' },
        { name: 'motion', displayName: 'Motion', structs: [{ name: 'ST_LIMITS' }], enums: [{ name: 'AXIS_STATE' }] },
        { name: 'plant-types', structs: [{ name: 'VALVE' }, { name: 'MOTOR' }] },
      ]),
    ).toEqual([
      { library: 'motion', label: 'Motion', types: ['AXIS_STATE', 'ST_LIMITS'] },
      { library: 'plant-types', label: 'plant-types', types: ['MOTOR', 'VALVE'] },
    ])
  })
})
