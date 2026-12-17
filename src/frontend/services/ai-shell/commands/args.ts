export interface ParsedArgs {
  positional: string[]
  flags: Record<string, string | undefined>
}

/** Splits `a b --key value --key=value --switch` into positional arguments and flags. */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  const positional: string[] = []
  const flags: Record<string, string | undefined> = {}
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (!arg.startsWith('--')) {
      positional.push(arg)
      continue
    }
    const body = arg.slice(2)
    const equals = body.indexOf('=')
    if (equals >= 0) {
      flags[body.slice(0, equals)] = body.slice(equals + 1)
    } else if (index + 1 < argv.length && !argv[index + 1].startsWith('--')) {
      flags[body] = argv[++index]
    } else {
      flags[body] = 'true'
    }
  }
  return { positional, flags }
}
