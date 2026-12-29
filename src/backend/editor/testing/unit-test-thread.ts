import { join } from 'node:path'
import { Worker } from 'node:worker_threads'

import {
  createUnitTestRunCollector,
  UNIT_TEST_TIMEOUT_MS,
  type WasiRun,
} from '@root/backend/shared/testing/strucpp-unit-tests'

/**
 * Runs a unit test module in its own worker thread, built next to `main.js` as `unit-test-worker.js`, and stops it
 * after `timeoutMs`. The module runs in the WebAssembly sandbox with no file or network access. The worker posts the
 * module's output as it is written, so a run that is stopped still returns what it printed.
 */
export function runUnitTestModule(
  wasm: Uint8Array,
  timeoutMs = UNIT_TEST_TIMEOUT_MS,
  workerScript = join(__dirname, 'unit-test-worker.js'),
): Promise<WasiRun> {
  return new Promise((resolve) => {
    const worker = new Worker(workerScript, { workerData: wasm })
    const collector = createUnitTestRunCollector()
    let done = false
    const finish = (run: WasiRun) => {
      if (done) return
      done = true
      clearTimeout(timer)
      void worker.terminate()
      resolve(run)
    }
    const timer = setTimeout(() => finish(collector.timedOut(timeoutMs)), timeoutMs)
    worker.on('message', (message: unknown) => {
      const run = collector.receive(message)
      if (run) finish(run)
    })
    worker.on('error', (error) => finish(collector.failed(`the test runner failed: ${error.message}`)))
    worker.on('exit', (code) => finish(collector.failed(`the test runner exited with code ${code} before reporting`)))
  })
}
