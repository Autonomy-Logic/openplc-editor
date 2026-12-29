/**
 * How the agent's shell compiles the project's HMI. The shell is built from the store alone, in places that have no
 * ports, so the app registers the preview build and the PLC library source once at startup and the shell asks here.
 */
import { createRegistry } from '../utils/registry'
import type { HmiPreviewBuild, HmiPreviewRequest } from './hmi-preview-types'
import type { StlibSourcePort } from './stlib-source-port'

export interface HmiChecker {
  /** Builds a preview module of the request, as the HMI editor does. */
  build: (request: HmiPreviewRequest) => Promise<HmiPreviewBuild>
  /** Where the PLC's library archives are read from, for the pins of library blocks screens bind to. */
  stlibSource?: StlibSourcePort
}

const checkerRegistry = createRegistry<HmiChecker>()

/** Registers the checker, or clears it with null; the last registration wins. */
export const setHmiChecker: (next: HmiChecker | null) => void = checkerRegistry.set

/** The registered checker, or null where the HMI cannot be built. */
export const getHmiChecker: () => HmiChecker | null = checkerRegistry.get
