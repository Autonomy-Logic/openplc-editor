/**
 * How the agent's shell runs unit tests. The shell is built from the store alone, in places that have no ports, so
 * the app registers the compiler port's runner once at startup and the shell asks for it here.
 */
import type { RunUnitTestsArgs, UnitTestRun } from './compiler-port'

export type UnitTestRunner = (args: RunUnitTestsArgs) => Promise<UnitTestRun>

let runner: UnitTestRunner | null = null

/** Registers the runner, or clears it with null; the last registration wins. */
export function setUnitTestRunner(next: UnitTestRunner | null): void {
  runner = next
}

/** The registered runner, or null where unit tests cannot run. */
export function getUnitTestRunner(): UnitTestRunner | null {
  return runner
}
