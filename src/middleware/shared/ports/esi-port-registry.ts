/**
 * How the agent's shell reaches the ESI repository. The shell is built from the store alone, in places that have no
 * ports, so the app registers the platform's port once at startup and the shell asks for it here.
 */
import { createRegistry } from '../utils/registry'
import type { EsiPort } from './esi-port'

const portRegistry = createRegistry<EsiPort>()

/** Registers the port, or clears it with null; the last registration wins. */
export const setShellEsiPort: (next: EsiPort | null) => void = portRegistry.set

/** The registered port, or null where there is no ESI repository. */
export const getShellEsiPort: () => EsiPort | null = portRegistry.get
