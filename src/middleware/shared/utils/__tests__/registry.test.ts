// @vitest-environment node
import { createRegistry } from '../registry'

describe('createRegistry', () => {
  it('holds nothing until a value is registered', () => {
    expect(createRegistry<string>().get()).toBeNull()
  })

  it('returns the last registered value, and null once cleared', () => {
    const registry = createRegistry<string>()
    registry.set('first')
    registry.set('second')
    expect(registry.get()).toBe('second')
    registry.set(null)
    expect(registry.get()).toBeNull()
  })

  it('keeps each registry apart', () => {
    const one = createRegistry<number>()
    const two = createRegistry<number>()
    one.set(1)
    expect(two.get()).toBeNull()
  })

  it('tells subscribers of every registration until they stop listening', () => {
    const registry = createRegistry<string>()
    const seen: (string | null)[] = []
    const stop = registry.subscribe(() => seen.push(registry.get()))
    registry.set('a')
    registry.set(null)
    stop()
    registry.set('b')
    expect(seen).toEqual(['a', null])
  })

  it('works through the bare functions, unbound from the registry', () => {
    const { set, get } = createRegistry<string>()
    set('loose')
    expect(get()).toBe('loose')
  })
})
