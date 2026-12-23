/**
 * How the agent's shell checks that the project compiles. The shell is built from the store alone, in places that
 * have no ports, so the app registers the compiler port's checker once at startup and the shell asks for it here.
 */
import { createRegistry } from '../utils/registry'
import type { CheckProgramArgs, ProgramCheck } from './compiler-port'

export type ProgramChecker = (args: CheckProgramArgs) => Promise<ProgramCheck>

const checkerRegistry = createRegistry<ProgramChecker>()

/** Registers the checker, or clears it with null; the last registration wins. */
export const setProgramChecker: (next: ProgramChecker | null) => void = checkerRegistry.set

/** The registered checker, or null where the project cannot be compiled. */
export const getProgramChecker: () => ProgramChecker | null = checkerRegistry.get
