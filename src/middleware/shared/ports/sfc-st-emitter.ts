/**
 * How the agent's `openplc pou st` reads an SFC POU as the compiler receives it. The shell is built from the store
 * alone, so the app registers the transpiler's SFC emitter once at startup and the shell asks for it here.
 */
import type { PLCProjectData } from './types'

/** The Structured Text of SFC POU `name` and its blocks, or why the transpiler refuses it. */
export type SfcStEmitter = (
  projectData: PLCProjectData,
  name: string,
) => { ok: true; st: string } | { ok: false; reason: string }

let emitter: SfcStEmitter | null = null

/** Registers the emitter, or clears it with null; the last registration wins. */
export function setSfcStEmitter(next: SfcStEmitter | null): void {
  emitter = next
}

/** The registered emitter, or null where the transpiler is not available. */
export function getSfcStEmitter(): SfcStEmitter | null {
  return emitter
}
