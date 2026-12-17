/**
 * How the agent's shell reaches the ESI repository. The shell is built from the store alone, in places that have no
 * ports, so the app registers the platform's port once at startup and the shell asks for it here.
 */
import type { EsiPort } from './esi-port'

let port: EsiPort | null = null

/** Registers the port, or clears it with null; the last registration wins. */
export function setShellEsiPort(next: EsiPort | null): void {
  port = next
}

/** The registered port, or null where there is no ESI repository. */
export function getShellEsiPort(): EsiPort | null {
  return port
}
