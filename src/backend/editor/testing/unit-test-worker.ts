/**
 * Worker thread entry: runs the unit test module it is given, posts each piece of output as it is written and, at the
 * end, what it printed and its exit code.
 */
import { parentPort, workerData } from 'node:worker_threads'

import { runWasiCommand } from '@root/backend/shared/testing/strucpp-unit-tests'

const port = parentPort
if (port) {
  const wasm: unknown = workerData
  try {
    if (!(wasm instanceof Uint8Array)) throw new Error('no test module was given')
    port.postMessage(runWasiCommand(wasm, (fd, bytes) => port.postMessage({ fd, bytes })))
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    port.postMessage({ stdout: '', stderr: `the test runner could not start: ${reason}\n`, exitCode: 1 })
  }
}
