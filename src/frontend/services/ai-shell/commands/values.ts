/** A bad argument; its message is shown to the agent as usage help. */
export class ArgumentError extends Error {}

export function parseNumber(key: string, value: string, min = -Infinity, max = Infinity): number {
  const number = Number(value)
  if (value.trim() === '' || !Number.isFinite(number)) throw new ArgumentError(`${key} must be a number`)
  if (number < min || number > max) throw new ArgumentError(`${key} must be between ${min} and ${max}`)
  return number
}

export function parseInteger(key: string, value: string, min = -Infinity, max = Infinity): number {
  const number = parseNumber(key, value, min, max)
  if (!Number.isInteger(number)) throw new ArgumentError(`${key} must be a whole number`)
  return number
}

export function parseBoolean(key: string, value: string): boolean {
  if (value === 'true') return true
  if (value === 'false') return false
  throw new ArgumentError(`${key} must be true or false`)
}

export function parseChoice<T extends string>(key: string, value: string, allowed: readonly T[]): T {
  const found = allowed.find((item) => item === value)
  if (found === undefined) throw new ArgumentError(`${key} must be one of ${allowed.join(', ')}`)
  return found
}

export const parsePort = (key: string, value: string): number => parseInteger(key, value, 1, 65535)

/** Splits `key=value` arguments; refuses keys outside `allowed`. */
export function parseAssignments(args: readonly string[], allowed: readonly string[]): Map<string, string> {
  const assignments = new Map<string, string>()
  for (const arg of args) {
    const equals = arg.indexOf('=')
    if (equals <= 0) throw new ArgumentError(`expected key=value, got '${arg}'`)
    const key = arg.slice(0, equals)
    if (!allowed.includes(key)) throw new ArgumentError(`unknown setting '${key}'; settings: ${allowed.join(', ')}`)
    assignments.set(key, arg.slice(equals + 1))
  }
  if (assignments.size === 0) throw new ArgumentError(`give at least one setting: ${allowed.join(', ')}`)
  return assignments
}

export function requireFlag(flags: Record<string, string | undefined>, key: string): string {
  const value = flags[key]
  if (value === undefined || value === 'true') throw new ArgumentError(`--${key} is required`)
  return value
}

/** What the agent reads in place of a stored credential, in project files and in command output. */
export const SECRET_PLACEHOLDER = '(hidden)'

/** A stored credential as the agent sees it: {@link SECRET_PLACEHOLDER} for any non-empty one. */
export const hideSecret = (value: unknown): unknown =>
  typeof value === 'string' && value !== '' ? SECRET_PLACEHOLDER : value

const SECRET_KEY = /password|privatekey|secret|hash/i

const flatten = (value: unknown, prefix: string, into: Map<string, string>): void => {
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) flatten(child, prefix ? `${prefix}.${key}` : key, into)
    return
  }
  into.set(prefix, SECRET_KEY.test(prefix) ? SECRET_PLACEHOLDER : JSON.stringify(value))
}

/** One line listing what changed between two versions of an entity, with secrets hidden. */
export function describeChange(label: string, before: unknown, after: unknown, limit = 8): string {
  const a = new Map<string, string>()
  const b = new Map<string, string>()
  flatten(before, '', a)
  flatten(after, '', b)
  const changes: string[] = []
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const from = a.get(key)
    const to = b.get(key)
    if (from === to) continue
    if (from === undefined) changes.push(`${key} = ${to ?? ''}`)
    else if (to === undefined) changes.push(`${key} removed`)
    else changes.push(`${key}: ${from} → ${to}`)
  }
  if (changes.length === 0) return `${label}: no change`
  const shown = changes.slice(0, limit).join(', ')
  return changes.length > limit ? `${label}: ${shown}, and ${changes.length - limit} more` : `${label}: ${shown}`
}
