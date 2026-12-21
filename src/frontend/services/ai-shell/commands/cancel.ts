import type { ChangeCommand } from '../overlay'
import type { CommandOutput } from './test-command'

/** The exit code of a command that was cancelled or ran out of time, as `timeout` gives it. */
export const STOPPED_EXIT_CODE = 124

export const CANCELLED_MESSAGE =
  'openplc: the command was cancelled before it ended; what it had already changed stays\n'

/** What a cancelled `openplc` command ends with; the shell reports the same. */
export const STOPPED_OUTPUT: CommandOutput = { stdout: '', stderr: CANCELLED_MESSAGE, exitCode: STOPPED_EXIT_CODE }

/** Thrown where a command finds that it was cancelled; the `openplc` command turns it into {@link STOPPED_OUTPUT}. */
export class CommandCancelled extends Error {
  constructor() {
    super('the command was cancelled')
    this.name = 'CommandCancelled'
  }
}

export const isCancelled = (error: unknown): error is CommandCancelled => error instanceof CommandCancelled

/** Throws {@link CommandCancelled} when `signal` was aborted. */
export function checkCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new CommandCancelled()
}

/**
 * The value of `task`, or {@link CommandCancelled} as soon as `signal` aborts. The task itself keeps running where it
 * cannot be stopped; what it resolves with afterwards is discarded.
 */
export function unlessCancelled<T>(signal: AbortSignal | undefined, task: Promise<T>): Promise<T> {
  if (!signal) return task
  if (signal.aborted) {
    task.catch(() => undefined)
    return Promise.reject(new CommandCancelled())
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new CommandCancelled())
    signal.addEventListener('abort', onAbort, { once: true })
    task.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        if (signal.aborted) reject(new CommandCancelled())
        else resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(signal.aborted ? new CommandCancelled() : error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

/** Waits `ms`, or throws {@link CommandCancelled} as soon as `signal` aborts. */
export function cancellableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const slept = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms)
  })
  return unlessCancelled(signal, slept).finally(() => clearTimeout(timer))
}

/**
 * Makes `command` refuse its first run when `signal` was aborted by then, so a cancelled command records no change.
 * Once it has run, replays of the recorded change are not affected.
 */
export function refusedOnceCancelled(command: ChangeCommand, signal: AbortSignal | undefined): ChangeCommand {
  if (!signal) return command
  const apply = command.apply
  let ran = false
  command.apply = (store) => {
    if (!ran && signal.aborted) return { ok: false, reason: 'the command was cancelled' }
    ran = true
    return apply(store)
  }
  return command
}
