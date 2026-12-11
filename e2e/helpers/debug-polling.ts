import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { type ElectronApplication, expect } from '@playwright/test'

const POLL_CHANNEL = 'debugger:get-variables-list'
const POLLED_GLOBAL = '__openplcE2ePolledIndexes'

/**
 * Debug-map leaf paths by packed index (`arrayIdx << 16 | elemIdx`), lower-cased, read from the build of `board` in
 * `projectPath`. Paths look like `instance0.seq[5]` or `config0.g_ext`.
 */
export function readDebugMapPaths(projectPath: string, board: string): Map<number, string> {
  const map: unknown = JSON.parse(readFileSync(join(projectPath, 'build', board, 'src', 'debug-map.json'), 'utf8'))
  const leaves: unknown = typeof map === 'object' && map !== null ? Reflect.get(map, 'leaves') : null
  if (!Array.isArray(leaves)) throw new Error('debug-map.json has no leaves')
  const paths = new Map<number, string>()
  for (const leaf of leaves) {
    if (typeof leaf !== 'object' || leaf === null) continue
    const arrayIdx = Number(Reflect.get(leaf, 'arrayIdx'))
    const elemIdx = Number(Reflect.get(leaf, 'elemIdx'))
    paths.set(((arrayIdx & 0xff) << 16) | (elemIdx & 0xffff), String(Reflect.get(leaf, 'path')).toLowerCase())
  }
  return paths
}

/**
 * Wraps the main process's debugger poll handler so every index the editor asks the target for is recorded, then
 * forwarded unchanged to the original handler.
 */
export async function recordPolledIndexes(app: ElectronApplication): Promise<void> {
  await app.evaluate(
    ({ ipcMain }, { channel, store }) => {
      const handlers: unknown = Reflect.get(ipcMain, '_invokeHandlers')
      const original: unknown = handlers instanceof Map ? handlers.get(channel) : undefined
      if (typeof original !== 'function') throw new Error(`no handler for ${channel}`)
      Reflect.set(globalThis, store, [])
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, (event, indexes: unknown) => {
        const seen: unknown = Reflect.get(globalThis, store)
        if (Array.isArray(seen) && Array.isArray(indexes)) seen.push(...indexes)
        return Reflect.apply(original, undefined, [event, indexes])
      })
    },
    { channel: POLL_CHANNEL, store: POLLED_GLOBAL },
  )
}

const clearPolled = (app: ElectronApplication): Promise<void> =>
  app.evaluate((_electron, store) => {
    Reflect.set(globalThis, store, [])
  }, POLLED_GLOBAL)

const readPolled = (app: ElectronApplication): Promise<number[]> =>
  app.evaluate((_electron, store) => {
    const seen: unknown = Reflect.get(globalThis, store)
    return Array.isArray(seen) ? seen.filter((index): index is number => typeof index === 'number') : []
  }, POLLED_GLOBAL)

export interface PollWindow {
  /** Debug-map paths polled in the window, lower-cased. */
  polled: Set<string>
  /** Expected paths that were never polled. */
  missing: string[]
  /** Polled paths that `allowed` rejects. */
  extra: string[]
}

/**
 * Collects polled paths from a clean start until all of `expected` are polled, retrying in a new window while paths
 * `allowed` rejects appear, so polls issued before the last scroll or resize do not count. Returns the last window.
 */
export async function pollWindow(
  app: ElectronApplication,
  paths: Map<number, string>,
  expected: () => Promise<Set<string>>,
  allowed: (path: string) => boolean,
  timeout = 30000,
): Promise<PollWindow> {
  let last: PollWindow = { polled: new Set(), missing: [], extra: [] }
  await expect(async () => {
    const want = await expected()
    await clearPolled(app)
    await expect
      .poll(
        async () => {
          const polled = new Set((await readPolled(app)).map((index) => paths.get(index) ?? `#${index}`))
          last = { polled, missing: [...want].filter((path) => !polled.has(path)), extra: [] }
          return last.missing
        },
        { timeout: 5000, intervals: [100] },
      )
      .toEqual([])
    last.extra = [...last.polled].filter((path) => !allowed(path))
    expect(last.extra).toEqual([])
  }).toPass({ timeout, intervals: [200] })
  return last
}
