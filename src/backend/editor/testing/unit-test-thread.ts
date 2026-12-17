import { join } from 'node:path'
import { Worker } from 'node:worker_threads'

import { UNIT_TEST_TIMEOUT_MS, type WasiRun } from '@root/backend/shared/testing/strucpp-unit-tests'

const isWasiRun = (value: unknown): value is WasiRun =>
  typeof value === 'object' &&
  value !== null &&
  'stdout' in value &&
  typeof value.stdout === 'string' &&
  'stderr' in value &&
  typeof value.stderr === 'string' &&
  'exitCode' in value &&
  typeof value.exitCode === 'number'

/**
 * Runs a unit test module in its own worker thread, built next to `main.js` as `unit-test-worker.js`, and stops it
 * after `timeoutMs`. The module runs in the WebAssembly sandbox with no file or network access.
 */
export function runUnitTestModule(
  wasm: Uint8Array,
  timeoutMs = UNIT_TEST_TIMEOUT_MS,
  workerScript = join(__dirname, 'unit-test-worker.js'),
): Promise<WasiRun> {
  return new Promise((resolve) => {
    const worker = new Worker(workerScript, { workerData: wasm })
    let done = false
    const finish = (run: WasiRun) => {
      if (done) return
      done = true
      clearTimeout(timer)
      void worker.terminate()
      resolve(run)
    }
    const timer = setTimeout(
      () => finish({ stdout: '', stderr: `the tests were stopped after ${timeoutMs / 1000} s\n`, exitCode: 124 }),
      timeoutMs,
    )
    worker.on('message', (message: unknown) =>
      finish(isWasiRun(message) ? message : { stdout: '', stderr: 'the test runner sent no result\n', exitCode: 1 }),
    )
    worker.on('error', (error) =>
      finish({ stdout: '', stderr: `the test runner failed: ${error.message}\n`, exitCode: 1 }),
    )
    worker.on('exit', (code) =>
      finish({ stdout: '', stderr: `the test runner exited with code ${code} before reporting\n`, exitCode: 1 }),
    )
  })
}
