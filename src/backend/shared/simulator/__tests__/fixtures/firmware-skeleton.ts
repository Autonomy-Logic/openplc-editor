/** The firmware sources each app ships, read from disk for tests of the OpenPLC Simulator build. */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** The firmware sources: `resources/sources` in the editor, `src/assets/firmware` in the web. */
export const FIRMWARE_SOURCES =
  ['resources/sources', 'src/assets/firmware'].map((dir) => join(process.cwd(), dir)).find((dir) => existsSync(dir)) ??
  'missing-firmware-sources'

/** Every file under `dir`, keyed by `prefix` plus its path below `dir`; subfolders only when `recurse`. */
export function readSourceTree(dir: string, prefix: string, recurse: boolean): Record<string, string> {
  const out: Record<string, string> = {}
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (recurse) Object.assign(out, readSourceTree(join(dir, entry.name), `${prefix}/${entry.name}`, true))
    } else out[`${prefix}/${entry.name}`] = readFileSync(join(dir, entry.name), 'utf8')
  }
  return out
}

/** The simulator's firmware skeleton as the desktop reads it: `arduino/` as `src/`, `Baremetal/` and the `wasm-sim/` tree. */
export function simulatorFirmwareSkeleton(): Record<string, string> {
  return {
    ...readSourceTree(join(FIRMWARE_SOURCES, 'arduino'), 'src', false),
    ...readSourceTree(join(FIRMWARE_SOURCES, 'Baremetal'), 'examples/Baremetal', false),
    ...readSourceTree(join(FIRMWARE_SOURCES, 'wasm-sim'), 'wasm-sim', true),
  }
}
