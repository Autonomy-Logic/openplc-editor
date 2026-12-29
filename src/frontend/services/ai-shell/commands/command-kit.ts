import type { OpenPLCStore } from '../../../store'
import { isLegalIdentifier } from '../../../utils/keywords'
import type { ApplyResult } from '../apply-code-text'
import type { ChangeCommand } from '../overlay'
import { ArgumentError, describeChange } from './values'

/** A command, or the usage text explaining why it cannot be built from its arguments. */
export type BuiltCommand = { ok: true; command: ChangeCommand } | { ok: false; usage: string }

let nextId = 0
const commandId = (): string => `cmd-${++nextId}`

export const usage = (text: string): BuiltCommand => ({ ok: false, usage: text })

const guarded =
  (apply: ChangeCommand['apply']): ChangeCommand['apply'] =>
  async (store) => {
    try {
      return await apply(store)
    } catch (error) {
      if (error instanceof ArgumentError) return { ok: false, reason: error.message }
      throw error
    }
  }

/** A command with a fixed summary. */
export const built = (summary: string, apply: ChangeCommand['apply']): BuiltCommand => ({
  ok: true,
  command: { id: commandId(), summary, apply: guarded(apply) },
})

/** A command whose summary `summarize` writes from the project before the first time it runs (on the shadow). */
export function summarizedCommand(
  label: string,
  summarize: (store: OpenPLCStore) => string,
  apply: ChangeCommand['apply'],
): BuiltCommand {
  let summarized = false
  const command: ChangeCommand = {
    id: commandId(),
    summary: label,
    apply: guarded(async (store) => {
      const summary = summarized ? command.summary : summarize(store)
      const result = await apply(store)
      if (result.ok && !summarized) {
        command.summary = summary
        summarized = true
      }
      return result
    }),
  }
  return { ok: true, command }
}

/**
 * A command whose summary lists what it changed in the entity `read` returns, worked out the first
 * time it runs (on the shadow project).
 */
export function describedCommand(
  label: string,
  read: (store: OpenPLCStore) => unknown,
  apply: ChangeCommand['apply'],
): BuiltCommand {
  let described = false
  const command: ChangeCommand = {
    id: commandId(),
    summary: label,
    apply: guarded(async (store) => {
      const before = read(store)
      const result = await apply(store)
      if (result.ok && !described) {
        command.summary = describeChange(label, before, read(store))
        described = true
      }
      return result
    }),
  }
  return { ok: true, command }
}

/** Builds a command, turning a bad argument into usage text. */
export function buildWith(help: string, build: () => BuiltCommand): BuiltCommand {
  try {
    return build()
  } catch (error) {
    if (error instanceof ArgumentError) return usage(`${error.message}\n  ${help}`)
    throw error
  }
}

export const fromResponse = (
  response: { ok: boolean; title?: string; message?: string } | undefined,
  fallback: string,
): ApplyResult =>
  response === undefined || response.ok
    ? { ok: true }
    : { ok: false, reason: response.message ?? response.title ?? fallback }

export const refuse = (reason: string): ApplyResult => ({ ok: false, reason })

/** Why `name` cannot name an element, or undefined when it can. */
export function identifierProblem(name: string): string | undefined {
  const [legal, reason] = isLegalIdentifier(name)
  return legal ? undefined : `'${name}' ${reason}`
}

export const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()
