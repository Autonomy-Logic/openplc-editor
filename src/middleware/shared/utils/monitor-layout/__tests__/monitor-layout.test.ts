import {
  addEntriesToMonitorTable,
  createMonitorTable,
  DEFAULT_MONITOR_TABLE_SIZE,
  emptyMonitorLayout,
  MONITOR_TABLE_MIN_SIZE,
  monitorLayoutHasEntries,
  moveMonitorTable,
  nextMonitorTableName,
  nextMonitorTablePosition,
  pruneMonitorLayout,
  removeEntryFromMonitorTable,
  removeMonitorTable,
  renameMonitorTable,
  resizeMonitorTable,
} from '..'

describe('monitor layout', () => {
  it('opens a table with the default size and the next free name', () => {
    const layout = createMonitorTable(emptyMonitorLayout(), { id: 'a' })

    expect(layout.tables).toEqual([
      {
        id: 'a',
        name: 'Table 1',
        entries: [],
        x: 0,
        y: 0,
        width: DEFAULT_MONITOR_TABLE_SIZE.width,
        height: DEFAULT_MONITOR_TABLE_SIZE.height,
      },
    ])
  })

  it('skips a name the user already took', () => {
    const layout = createMonitorTable(emptyMonitorLayout(), { id: 'a', name: 'Table 2' })

    expect(nextMonitorTableName(layout.tables)).toBe('Table 3')
  })

  it('keeps the order tags were dropped in and ignores one already in the table', () => {
    let layout = createMonitorTable(emptyMonitorLayout(), { id: 'a' })
    layout = addEntriesToMonitorTable(layout, 'a', ['main:motor', 'main:pump'])
    layout = addEntriesToMonitorTable(layout, 'a', ['main:motor', 'main:valve'])

    expect(layout.tables[0].entries).toEqual(['main:motor', 'main:pump', 'main:valve'])
  })

  it('drops one tag without touching the rest', () => {
    let layout = createMonitorTable(emptyMonitorLayout(), { id: 'a', entries: ['main:motor', 'main:pump'] })
    layout = removeEntryFromMonitorTable(layout, 'a', 'main:motor')

    expect(layout.tables[0].entries).toEqual(['main:pump'])
  })

  it('never moves a table off the canvas, and never shrinks one past its minimum', () => {
    let layout = createMonitorTable(emptyMonitorLayout(), { id: 'a' })
    layout = moveMonitorTable(layout, 'a', -40, 12.6)
    layout = resizeMonitorTable(layout, 'a', { x: -5, y: 13, width: 10, height: 10 })

    expect(layout.tables[0]).toMatchObject({
      x: 0,
      y: 13,
      width: MONITOR_TABLE_MIN_SIZE.width,
      height: MONITOR_TABLE_MIN_SIZE.height,
    })
  })

  it('renames a table, and keeps the old name when the new one is blank', () => {
    let layout = createMonitorTable(emptyMonitorLayout(), { id: 'a', name: 'Motors' })
    layout = renameMonitorTable(layout, 'a', '  Pumps  ')
    expect(layout.tables[0].name).toBe('Pumps')

    layout = renameMonitorTable(layout, 'a', '   ')
    expect(layout.tables[0].name).toBe('Pumps')
  })

  it('removes a table and reports whether any tag is left', () => {
    let layout = createMonitorTable(emptyMonitorLayout(), { id: 'a', entries: ['main:motor'] })
    expect(monitorLayoutHasEntries(layout)).toBe(true)

    layout = removeMonitorTable(layout, 'a')
    expect(layout.tables).toEqual([])
    expect(monitorLayoutHasEntries(layout)).toBe(false)
  })

  it('drops the entries whose tag the project no longer declares', () => {
    const layout = createMonitorTable(emptyMonitorLayout(), { id: 'a', entries: ['main:motor', 'main:gone'] })

    expect(pruneMonitorLayout(layout, new Set(['main:motor'])).tables[0].entries).toEqual(['main:motor'])
  })

  it('lays new tables out left to right and wraps them at the canvas width', () => {
    const table = { id: 'a', name: 'Table 1', entries: [], x: 0, y: 0, width: 460, height: 260 }

    expect(nextMonitorTablePosition([], 1000)).toEqual({ x: 16, y: 16 })
    expect(nextMonitorTablePosition([table], 1000)).toEqual({ x: 492, y: 16 })
    expect(nextMonitorTablePosition([table, table], 1000)).toEqual({ x: 16, y: 292 })
  })
})
