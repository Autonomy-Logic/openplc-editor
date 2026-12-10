/**
 * Delete and Backspace in the LD POU canvas delete only the selected elements; Ctrl or ⌘ with either key asks to
 * delete the selected rung, whether it was selected from its number or through one of its elements.
 */
import { pouCanvas } from '@root/backend/shared/transpilers/st-transpiler/__tests__/ld-relayout-corpus/pou-canvas'
import { seriesRung } from '@root/backend/shared/transpilers/st-transpiler/__tests__/ld-relayout-corpus/rung-builder'
import type { OpenPLCStore } from '@root/frontend/store'
import { act, fireEvent, within } from '@testing-library/react'

import {
  installLadderScreen,
  ladderStore,
  nodeElement,
  renderLadder,
  settle,
  storedRungs,
} from '@root/backend/shared/transpilers/st-transpiler/__tests__/ld-relayout-corpus/ladder-screen'

installLadderScreen()

const POU = 'main'

const RUNGS = [
  seriesRung('rung_a', [
    { kind: 'contact', id: 'A1', name: 'Start' },
    { kind: 'coil', id: 'A2', name: 'Motor' },
  ]),
  seriesRung('rung_b', [
    { kind: 'contact', id: 'B1', name: 'Stop' },
    { kind: 'coil', id: 'B2', name: 'Lamp' },
  ]),
]

type Modifier = 'Control' | 'Meta'

async function open(): Promise<{ store: OpenPLCStore; canvas: HTMLElement; container: HTMLElement }> {
  const store = ladderStore([{ name: POU, rungs: RUNGS }])
  const { container } = await renderLadder(store, POU)
  return { store, canvas: pouCanvas(container), container }
}

/** The rung the delete-rung confirmation was opened for, or null when it is not open. */
function rungToDelete(store: OpenPLCStore): string | null {
  const modal = store.getState().modals['confirm-delete-element']
  if (modal?.open !== true) return null
  const data: unknown = modal.data
  return typeof data === 'object' && data !== null && 'id' in data && typeof data.id === 'string' ? data.id : null
}

function nodeIds(store: OpenPLCStore, rungIndex: number): string[] {
  return (storedRungs(store, POU)[rungIndex]?.nodes ?? []).map((node) => node.id)
}

/** Selects element `nodeId` of rung `rungIndex` as a click on it does, with the focus left on the canvas. */
async function selectElement(store: OpenPLCStore, canvas: HTMLElement, rungIndex: number, nodeId: string) {
  const rung = storedRungs(store, POU)[rungIndex]
  const node = rung?.nodes.find((candidate) => candidate.id === nodeId)
  if (rung === undefined || node === undefined) throw new Error(`rung ${rungIndex} has no element ${nodeId}`)
  act(() => {
    store.getState().ladderFlowActions.setSelectedNodes({ editorName: POU, rungId: rung.id, nodes: [node] })
  })
  await settle()
  act(() => canvas.focus())
}

/** Selects rung `rungIndex` with a click on its number, which puts the focus on the canvas. */
async function selectRung(container: HTMLElement, rungIndex: number) {
  fireEvent.click(within(container).getAllByLabelText('Rung gutter')[rungIndex])
  await settle()
}

/** Presses `key` on `target` as a keyboard does: the modifiers go down first and up last. */
async function press(target: Element, key: string, modifier?: Modifier, shift = false) {
  const held = { ctrlKey: modifier === 'Control', metaKey: modifier === 'Meta', shiftKey: shift }
  if (modifier) fireEvent.keyDown(target, { key: modifier, ...held })
  if (shift) fireEvent.keyDown(target, { key: 'Shift', ...held })
  const delivered = fireEvent.keyDown(target, { key, ...held })
  fireEvent.keyUp(target, { key, ...held })
  if (shift) fireEvent.keyUp(target, { key: 'Shift' })
  if (modifier) fireEvent.keyUp(target, { key: modifier })
  await settle()
  return delivered
}

describe.each(['Delete', 'Backspace'])('%s in the LD POU canvas', (key) => {
  it('with an element selected, deletes only the element and keeps its rung', async () => {
    const { store, canvas } = await open()
    await selectElement(store, canvas, 0, 'A1')

    await press(canvas, key)

    expect({ rungToDelete: rungToDelete(store), rungA: nodeIds(store, 0) }).toEqual({
      rungToDelete: null,
      rungA: expect.not.arrayContaining(['A1']),
    })
    expect(nodeIds(store, 0)).toContain('A2')
  })

  it('with a rung selected from its number and no element selected, does nothing', async () => {
    const { store, canvas, container } = await open()
    await selectRung(container, 1)
    const before = storedRungs(store, POU).map((rung) => rung.nodes.length)

    await press(canvas, key)

    expect({
      rungToDelete: rungToDelete(store),
      sizes: storedRungs(store, POU).map((rung) => rung.nodes.length),
    }).toEqual({ rungToDelete: null, sizes: before })
  })
})

describe.each([
  ['Control', 'Delete'],
  ['Meta', 'Backspace'],
] as const)('%s + %s in the LD POU canvas', (modifier, key) => {
  it('with a rung selected from its number, asks to delete that rung', async () => {
    const { store, canvas, container } = await open()
    await selectRung(container, 1)

    await press(canvas, key, modifier)

    expect(rungToDelete(store)).toBe('rung_b')
  })

  it('with an element selected, asks to delete its rung and leaves the element in place', async () => {
    const { store, canvas } = await open()
    await selectElement(store, canvas, 0, 'A1')

    await press(canvas, key, modifier)

    expect({ rungToDelete: rungToDelete(store), hasA1: nodeIds(store, 0).includes('A1') }).toEqual({
      rungToDelete: 'rung_a',
      hasA1: true,
    })
  })
})

describe.each([
  ['Control', 'Delete'],
  ['Meta', 'Backspace'],
] as const)('%s + Shift + %s in the LD POU canvas', (modifier, key) => {
  it.each([
    ['a rung selected from its number', false],
    ['an element selected', true],
  ])('with %s, leaves the key to the Delete POU menu item and deletes nothing', async (_case, withElement) => {
    const { store, canvas, container } = await open()
    if (withElement) await selectElement(store, canvas, 0, 'A1')
    else await selectRung(container, 0)
    const before = storedRungs(store, POU).map((rung) => rung.nodes.length)

    const delivered = await press(canvas, key, modifier, true)

    expect({
      delivered,
      rungToDelete: rungToDelete(store),
      sizes: storedRungs(store, POU).map((rung) => rung.nodes.length),
    }).toEqual({ delivered: true, rungToDelete: null, sizes: before })
  })
})

describe.each([
  ['Control', 'Delete'],
  ['Meta', 'Backspace'],
] as const)('%s + %s away from the canvas itself', (modifier, key) => {
  it('on a selected element inside the canvas, asks to delete its rung and keeps the element', async () => {
    const { store, canvas, container } = await open()
    await selectElement(store, canvas, 0, 'A1')

    await press(nodeElement(container, 'A1'), key, modifier)

    expect({ rungToDelete: rungToDelete(store), hasA1: nodeIds(store, 0).includes('A1') }).toEqual({
      rungToDelete: 'rung_a',
      hasA1: true,
    })
  })

  it('in the rung comment field, leaves the key to the field and deletes nothing', async () => {
    const { store, canvas, container } = await open()
    await selectRung(container, 0)
    await press(canvas, '/', modifier)
    const field = within(container).getByLabelText('Rung comment field')
    const before = storedRungs(store, POU).map((rung) => rung.nodes.length)

    const delivered = await press(field, key, modifier)

    expect({
      delivered,
      rungToDelete: rungToDelete(store),
      sizes: storedRungs(store, POU).map((rung) => rung.nodes.length),
    }).toEqual({ delivered: true, rungToDelete: null, sizes: before })
  })
})
