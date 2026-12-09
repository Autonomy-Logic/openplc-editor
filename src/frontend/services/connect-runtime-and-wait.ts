import type { OpenPLCStore } from '../store'
import { connectRuntime, type RuntimeConnectOptions, type RuntimeConnectPorts } from './runtime-connect'

export type RuntimeConnectResult = 'connected' | 'cancelled' | 'failed' | 'provisioning-flow'

/** Resolves when the runtime connection settles: connected, back to disconnected (cancelled) or in error (failed). */
function awaitRuntimeConnection(store: OpenPLCStore): Promise<Exclude<RuntimeConnectResult, 'provisioning-flow'>> {
  return new Promise((resolve) => {
    let unsubscribe: (() => void) | null = null
    let settled = false

    const check = (): void => {
      if (settled) return
      const status = store.getState().runtimeConnection.connectionStatus
      if (status === 'connecting') return
      settled = true
      unsubscribe?.()
      resolve(status === 'connected' ? 'connected' : status === 'error' ? 'failed' : 'cancelled')
    }

    unsubscribe = store.subscribe((state) => state.runtimeConnection.connectionStatus, check)
    check()
  })
}

/**
 * Starts the runtime connect and waits for the sign-in to end, with no timeout while its dialog is open. Resolves
 * `connected` at once when the runtime is already connected.
 */
export async function connectRuntimeAndWait(
  store: OpenPLCStore,
  ports: RuntimeConnectPorts,
  options: RuntimeConnectOptions = {},
): Promise<RuntimeConnectResult> {
  const outcome = await connectRuntime(store, ports, options)
  if (outcome === 'failed' || outcome === 'provisioning-flow') return outcome
  return awaitRuntimeConnection(store)
}
