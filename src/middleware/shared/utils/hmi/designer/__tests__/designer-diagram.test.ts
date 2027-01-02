import type { HmiWidgetCatalog, HmiWidgetInfo } from '../../../../ports/hmi-preview-types'
import {
  bendsOf,
  designRecords,
  diagramOf,
  formatPath,
  gridOf,
  MAX_POINTS,
  numberProp,
  parsePath,
  pathSetsLive,
  pipePoints,
  pipeProps,
  portAt,
  snap,
  spreadPoints,
  toCanvas,
  toDesign,
  withTheirPipes,
} from '../designer-diagram'
import { setProperties } from '../designer-edits'
import { parseDesignerBlock } from '../designer-model'

const widget = (name: string, base: string, properties: HmiWidgetInfo['properties'] = []): HmiWidgetInfo => ({
  name,
  library: 'StandardWidgets',
  extends: base,
  properties,
  outputs: [],
  events: [],
})
const CATALOG: HmiWidgetCatalog = {
  widgets: new Map(
    [
      widget('HmiElement', ''),
      widget('HmiHorizontalStack', 'HmiStack'),
      widget('HmiDiagram', 'HmiContainer', [
        { name: 'Grid', type: 'DINT', kind: 'number', group: 'display', defaultValue: '10', declaredBy: 'HmiDiagram' },
      ]),
      widget('HmiVessel', 'HmiElement'),
      widget('HmiPipe', 'HmiElement'),
    ].map((w) => [w.name.toUpperCase(), w]),
  ),
  colors: [],
}

const SCREEN = `FUNCTION_BLOCK S EXTENDS HmiScreen
  VAR
    Col : HmiHorizontalStack;
    Plant : HmiDiagram := (Grid := 20);
    Free : HmiDiagram;
    A : HmiVessel := (Parent := 'Plant', X := 40, Y := 30);
    B : HmiVessel := (Parent := 'Plant');
    C : HmiVessel := (Parent := 'Col');
    P1 : HmiPipe := (Parent := 'Plant', Source := 'A', Target := 'B', Path := '100,30; 100,200;bad;7');
    P2 : HmiPipe := (Parent := 'Plant', Source := 'B', Target := 'C');
    P3 : HmiPipe := (Parent := 'Plant', Source := Main.Name, Target := 'C');
  END_VAR
END_FUNCTION_BLOCK
`
function model() {
  const parsed = parseDesignerBlock(SCREEN, (t) => CATALOG.widgets.has(t.toUpperCase()))
  if (!parsed.ok) throw new Error('fixture does not parse')
  return parsed.model
}
const element = (name: string) => {
  const found = model().elements.find((e) => e.name === name)
  if (!found) throw new Error(`no ${name}`)
  return found
}

describe('designer diagrams', () => {
  it('reads ports, diagram frames and pipe routes out of design-mode bounds', () => {
    const records = designRecords(
      [
        { id: 2, x: 0, y: 0, width: 100, height: 100 },
        { id: -(2 * 8 + 7) - 1, x: 10, y: 20, width: 32768, height: 0 },
        { id: -(4 * 8 + 1) - 1, x: 50, y: 60, width: 0, height: 0 },
        { id: -(4 * 8 + 3) - 1, x: 30, y: 60, width: 0, height: 0 },
        { id: -(1000000 + 7 * 512 + 1), x: 5, y: 6, width: 0, height: 0 },
        { id: -(1000000 + 7 * 512 + 0), x: 1, y: 2, width: 0, height: 0 },
        { id: -(9 * 8 + 1) - 1, x: 0, y: 0, width: 0, height: 0 },
        { id: -(4 * 8 + 5) - 1, x: 0, y: 0, width: 0, height: 0 },
      ],
      [
        { id: 2, screen: 'S', element: 'Plant' },
        { id: 4, screen: 's', element: 'A' },
        { id: 7, screen: 'S', element: 'P1' },
        { id: 9, screen: 'Other', element: 'X' },
      ],
      'S',
    )
    expect(records.frames.get('PLANT')).toEqual({ x: 10, y: 20, scale: 0.5 })
    expect(records.ports).toEqual([
      { element: 'A', port: 1, x: 50, y: 60 },
      { element: 'A', port: 3, x: 30, y: 60 },
    ])
    expect(records.routes.get('P1')).toEqual([
      { x: 1, y: 2 },
      { x: 5, y: 6 },
    ])
  })

  it('converts between the canvas and design units, and snaps to the grid', () => {
    const frame = { x: 10, y: 20, scale: 0.5 }
    expect(toDesign(frame, { x: 30, y: 70 })).toEqual({ x: 40, y: 100 })
    expect(toCanvas(frame, { x: 40, y: 100 })).toEqual({ x: 30, y: 70 })
    expect(snap(14, 10)).toBe(10)
    expect(snap(16, 10)).toBe(20)
    expect(snap(16.4, 0)).toBe(16)
  })

  it('finds the diagram an element is placed in, its grid and its numbers', () => {
    const m = model()
    expect(diagramOf(m, CATALOG, 'A')?.name).toBe('Plant')
    expect(diagramOf(m, CATALOG, 'C')).toBeNull()
    expect(diagramOf(m, CATALOG, 'Col')).toBeNull()
    expect(gridOf(CATALOG, element('Plant'))).toBe(20)
    expect(gridOf(CATALOG, element('Free'))).toBe(10)
    expect(numberProp(CATALOG, element('A'), 'X', 0)).toBe(40)
    expect(numberProp(CATALOG, element('B'), 'X', 0)).toBe(0)
  })

  it('reads and writes Path as HmiPipe does', () => {
    expect(bendsOf(element('P1'))).toEqual([
      { x: 100, y: 30 },
      { x: 100, y: 200 },
    ])
    expect(bendsOf(element('P2'))).toEqual([])
    expect(parsePath('1,2,3;-4.6,5;x,1;;8 , 9')).toEqual([
      { x: -5, y: 5 },
      { x: 8, y: 9 },
    ])
    const many = Array.from({ length: 12 }, (_, i) => ({ x: i, y: i }))
    expect(parsePath(formatPath(many))).toHaveLength(12)
    expect(parsePath(formatPath(Array.from({ length: 200 }, (_, i) => ({ x: i, y: i }))))).toHaveLength(MAX_POINTS)
    expect(formatPath([{ x: 1.4, y: 2.6 }])).toBe('1,3')
  })

  it('spreads the points of a pipe along its route, corners first', () => {
    const route = [
      { x: 0, y: 0 },
      { x: 0, y: 40 },
      { x: 120, y: 40 },
      { x: 120, y: 100 },
    ]
    const points = spreadPoints(route, 8)
    expect(points).toHaveLength(8)
    expect(points).toContainEqual({ x: 0, y: 40 })
    expect(points).toContainEqual({ x: 120, y: 40 })
    expect(points.every((p) => p.x === 0 || p.y === 40 || p.x === 120)).toBe(true)
    expect(points).not.toContainEqual(route[0])
    expect(points).not.toContainEqual(route[3])
    expect(spreadPoints(route, 1)).toEqual([{ x: 70, y: 40 }])
    expect(spreadPoints([route[0]], 8)).toEqual([])
  })

  it('shows a pipe its shape, or points along its route when the shape has fewer than it offers', () => {
    const route = [
      { x: 0, y: 0 },
      { x: 90, y: 0 },
    ]
    const shape = Array.from({ length: 8 }, (_, i) => ({ x: 10 * (i + 1), y: 5 }))
    expect(pipePoints(shape, route, 8)).toEqual(shape)
    expect(pipePoints(shape.slice(0, 2), route, 8).map((p) => p.x)).toEqual([10, 20, 30, 40, 50, 60, 70, 80])
    expect(pathSetsLive(shape)).toBe(true)
    expect(pathSetsLive([...shape, { x: 1, y: 1 }])).toBe(false)
  })

  it('describes a new pipe between ports, and the pipes that go with a deleted element', () => {
    expect(pipeProps({ element: 'A', port: 1, x: 0, y: 0 }, { element: 'B', port: 3, x: 0, y: 0 })).toEqual([
      ['Source', "'A'"],
      ['SourcePort', 'HMI_PORT#Right'],
      ['Target', "'B'"],
      ['TargetPort', 'HMI_PORT#Left'],
    ])
    expect(withTheirPipes(model(), CATALOG, ['B'])).toEqual(['B', 'P1', 'P2'])
    expect(withTheirPipes(model(), CATALOG, ['P1', 'A'])).toEqual(['P1', 'A'])
  })

  it('picks the nearest accepted port within the radius', () => {
    const ports = [
      { element: 'A', port: 0, x: 0, y: 0 },
      { element: 'B', port: 2, x: 4, y: 0 },
    ]
    expect(portAt(ports, { x: 3, y: 0 }, 5)?.element).toBe('B')
    expect(portAt(ports, { x: 3, y: 0 }, 5, (p) => p.element === 'A')?.element).toBe('A')
    expect(portAt(ports, { x: 30, y: 0 }, 5)).toBeNull()
  })

  it('sets several properties in one edit', () => {
    const isWidget = (t: string) => CATALOG.widgets.has(t.toUpperCase())
    const result = setProperties(
      SCREEN,
      model(),
      'B',
      [
        ['X', '60'],
        ['Y', '80'],
      ],
      isWidget,
    )
    if (!result.ok) throw new Error(result.message)
    expect(result.source).toContain("B : HmiVessel := (Parent := 'Plant', X := 60, Y := 80);")
    expect(setProperties(SCREEN, model(), 'Nope', [['X', '1']], isWidget).ok).toBe(false)
  })
})
