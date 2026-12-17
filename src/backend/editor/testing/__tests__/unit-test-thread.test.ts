import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runUnitTestModule } from '../unit-test-thread'

let dir: string

const worker = (name: string, source: string): string => {
  const path = join(dir, `${name}.js`)
  writeFileSync(path, source)
  return path
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'unit-test-thread-'))
})

afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('runUnitTestModule', () => {
  it('hands the module to the worker and returns its result', async () => {
    const script = worker(
      'echo',
      `const { parentPort, workerData } = require('node:worker_threads')
parentPort.postMessage({ stdout: 'bytes ' + workerData.length, stderr: '', exitCode: 1 })`,
    )

    await expect(runUnitTestModule(new Uint8Array([1, 2, 3]), 5000, script)).resolves.toEqual({
      stdout: 'bytes 3',
      stderr: '',
      exitCode: 1,
    })
  })

  it('stops a run that takes longer than the limit', async () => {
    const script = worker('hang', 'for (;;) {}')

    const run = await runUnitTestModule(new Uint8Array(), 300, script)

    expect(run.exitCode).toBe(124)
    expect(run.stderr).toContain('stopped after 0.3 s')
  })

  it('reports a worker that ends without a result or sends something else', async () => {
    const silent = await runUnitTestModule(new Uint8Array(), 5000, worker('silent', 'process.exit(7)'))
    const garbled = await runUnitTestModule(
      new Uint8Array(),
      5000,
      worker('garbled', `require('node:worker_threads').parentPort.postMessage('nope')`),
    )

    expect(silent).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('exited with code 7') })
    expect(garbled).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('sent no result') })
  })
})
