/**
 * How the agent's shell runs unit tests. The shell is built from the store alone, in places that have no ports, so
 * the app registers the compiler port's runner once at startup and the shell asks for it here.
 */
import { createRegistry } from '../utils/registry'
import type { RunUnitTestsArgs, UnitTestRun } from './compiler-port'

export type UnitTestRunner = (args: RunUnitTestsArgs) => Promise<UnitTestRun>

const runnerRegistry = createRegistry<UnitTestRunner>()

/** Registers the runner, or clears it with null; the last registration wins. */
export const setUnitTestRunner: (next: UnitTestRunner | null) => void = runnerRegistry.set

/** The registered runner, or null where unit tests cannot run. */
export const getUnitTestRunner: () => UnitTestRunner | null = runnerRegistry.get
