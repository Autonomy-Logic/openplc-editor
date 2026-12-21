import { getAgentConsent } from '../../../../middleware/shared/ports/agent-consent'
import {
  type AgentDebugger,
  type AgentDebugTarget,
  getAgentDebugger,
} from '../../../../middleware/shared/ports/agent-debugger'
import type { DebugEnumMember } from '../../../../middleware/shared/ports/types'
import type { OpenPLCStore } from '../../../store'
import { debugProfileFor } from '../../../utils/debug-medium-profile'
import { packDebugAddr, parseDebugMap } from '../../../utils/debug-parser'
import { walkDebugResponse } from '../../../utils/debug-response-walker'
import type { TargetEndian } from '../../../utils/endian'
import { parseDurationLiteral } from '../../../utils/iec-duration'
import { encodeForceValue, isForcedValueHigh } from '../../../utils/variable-sizes'
import type { AgentOverlay } from '../overlay'
import { parseArgs, type ParsedArgs } from './args'
import { cancellableSleep, checkCancelled, isCancelled, unlessCancelled } from './cancel'
import type { CommandOutput } from './test-command'

export const DEBUG_HELP = [
  'debug open                  build the project as the user has it and start a debug session on the selected target, in the debugger the user sees (pending changes are not in it)',
  'debug close                 release every forced variable and end the session (on the simulator: stop it)',
  'debug status                target, session, PLC state and forced variables',
  'debug list [FILTER]         the variables the session can read, with their types',
  'debug read <variable>...    current values; a structure, an array or a block instance reads every member',
  'debug trace <variable>... [--for T#2s | --samples N] [--every T#100ms] [--changes] (values over time, one row per sample; --changes keeps the rows where a value changed)',
  'debug force <variable> <value> (holds the variable at the value until it is released)',
  'debug release <variable>... | --all',
  'debug start | debug stop    run or stop the PLC program (on the simulator: the same as open and close)',
  'debug wait <duration>       let time pass, e.g. T#500ms (at most T#60s)',
]

/** The most variables one read prints. */
export const MAX_READ_VARIABLES = 64
/** The most variables one trace samples. */
export const MAX_TRACE_VARIABLES = 8
/** The most rows one trace samples. */
export const MAX_TRACE_SAMPLES = 200
/** The longest one trace or wait lasts. */
export const MAX_DURATION_MS = 60_000
const MIN_EVERY_MS = 10
const DEFAULT_FOR_MS = 2000
const DEFAULT_EVERY_MS = 100
const MAX_LISTED = 200
const MAX_NEAR = 8

const ok = (stdout: string, stderr = ''): CommandOutput => ({ stdout, stderr, exitCode: 0 })

const failure = (message: string, exitCode = 1): CommandOutput => ({
  stdout: '',
  stderr: `openplc debug: ${message}\n`,
  exitCode,
})

const usageOf = (verb: string): string =>
  DEBUG_HELP.filter((line) => line.includes(`debug ${verb}`))
    .map((line) => `openplc ${line}`)
    .join('\n  ')

const usage = (verb: string, problem?: string): CommandOutput =>
  failure(`${problem === undefined ? '' : `${problem}\n`}usage: ${usageOf(verb)}`, 2)

/** How long each control may take before the command gives up on it. */
export const DEBUG_TIMEOUTS_MS = { open: 11 * 60_000, close: 60_000, setPlcState: 60_000, io: 15_000 }

function within<T>(what: string, ms: number, task: Promise<T>, signal?: AbortSignal): Promise<T> {
  const limited = new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms / 1000} s`)), ms)
    signal?.addEventListener('abort', () => clearTimeout(timer), { once: true })
    task.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
  return unlessCancelled(signal, limited)
}

/**
 * The controls with a time limit on each, so a target that stops answering cannot hold the shell. Once `signal` aborts,
 * no control starts and the answer of one already asked is discarded.
 */
function guarded(controls: AgentDebugger, signal: AbortSignal | undefined): AgentDebugger {
  const call = <T>(what: string, ms: number, start: () => Promise<T>): Promise<T> => {
    checkCancelled(signal)
    return within(what, ms, start(), signal)
  }
  return {
    target: () => controls.target(),
    open: () => call('the debugger', DEBUG_TIMEOUTS_MS.open, () => controls.open(signal)),
    close: () => call('the debugger', DEBUG_TIMEOUTS_MS.close, () => controls.close()),
    setPlcState: (state) => call('the target', DEBUG_TIMEOUTS_MS.setPlcState, () => controls.setPlcState(state)),
    readVariables: (indexes) => call('the target', DEBUG_TIMEOUTS_MS.io, () => controls.readVariables(indexes)),
    force: (variable, value, high) =>
      call('the target', DEBUG_TIMEOUTS_MS.io, () => controls.force(variable, value, high)),
    release: (variable) => call('the target', DEBUG_TIMEOUTS_MS.io, () => controls.release(variable)),
  }
}

/** One variable the session can read. */
export interface DebugVariable {
  /** The path the agent types and reads: `program.variable.member[index]`. */
  name: string
  /** The key the debugger marks the variable forced under. */
  key: string
  index: number
  type: string
  enumValues?: DebugEnumMember[]
  /** True for a variable the compiler created. */
  generated: boolean
}

interface Session {
  /** Each variable once, under its preferred name, in the debugger's order. */
  variables: DebugVariable[]
  /** Every name a variable answers to, normalised, to the variable. */
  byName: Map<string, DebugVariable>
  byIndex: Map<number, DebugVariable>
  /** Indexes of the variables forced now, by the agent or by the user. */
  forced: Set<number>
  endian: TargetEndian
  batchSize: number
}

const normal = (name: string): string => name.trim().toUpperCase().replace(':', '.')

/** The open debug session of `store` as the shell addresses it, or null when no session is open. */
export function debugSessionOf(store: OpenPLCStore): Session | null {
  const state = store.getState()
  const workspace = state.workspace
  if (!workspace.isDebuggerVisible) return null

  const types = new Map<number, string>()
  const map = workspace.debugCContent === null ? undefined : parseDebugMap(workspace.debugCContent)
  for (const leaf of map?.leaves ?? []) {
    const packed = packDebugAddr(leaf)
    if (!types.has(packed)) types.set(packed, leaf.type)
  }

  const variables: DebugVariable[] = []
  const byName = new Map<string, DebugVariable>()
  const byIndex = new Map<number, DebugVariable>()
  for (const [key, index] of workspace.debugVariableIndexes) {
    const node = workspace.debugVariableTree.get(key)
    const type = types.get(index) ?? node?.type
    if (type === undefined) continue
    const name = key.replace(':', '.')
    const variable: DebugVariable = {
      name,
      key,
      index,
      type,
      ...(node?.enumValues ? { enumValues: node.enumValues } : {}),
      generated: node?.isCompilerGenerated === true || /(^|\.)(_TMP_|__)/i.test(name),
    }
    const known = byIndex.get(index)
    if (known === undefined) {
      byIndex.set(index, variable)
      variables.push(variable)
    }
    if (!byName.has(normal(name))) byName.set(normal(name), known ?? variable)
  }

  const forced = new Set<number>()
  for (const key of workspace.debugForcedVariables.keys()) {
    const index = workspace.debugVariableIndexes.get(key) ?? byName.get(normal(key))?.index
    if (index !== undefined) forced.add(index)
  }

  return {
    variables,
    byName,
    byIndex,
    forced,
    endian: workspace.debugTargetEndian,
    batchSize: debugProfileFor(state.deviceConnection.debugTransport).batchSize,
  }
}

/** Where `wanted` starts in `name` as whole path segments, or -1. */
function segmentStart(name: string, wanted: string): number {
  for (let at = 0; at >= 0 && at < name.length; ) {
    if (name.startsWith(wanted, at)) {
      const next = name[at + wanted.length]
      if (next === undefined || next === '.' || next === '[') return at
    }
    const dot = name.indexOf('.', at)
    if (dot < 0) return -1
    at = dot + 1
  }
  return -1
}

function distance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let row = 1; row <= a.length; row++) {
    const current = [row]
    for (let column = 1; column <= b.length; column++) {
      const cost = a[row - 1] === b[column - 1] ? 0 : 1
      current.push(Math.min(previous[column] + 1, current[column - 1] + 1, previous[column - 1] + cost))
    }
    previous = current
  }
  return previous[b.length]
}

const lastSegment = (name: string): string => (name.split('.').pop() ?? name).replace(/\[.*$/, '')

/** Names of the session close to a path it does not have. */
function nearMatches(session: Session, wanted: string): string[] {
  const segment = lastSegment(wanted)
  const candidates = session.variables.filter((variable) => !variable.generated)
  const containing = segment === '' ? [] : candidates.filter((variable) => normal(variable.name).includes(segment))
  const near =
    containing.length > 0
      ? containing
      : candidates.filter((variable) => distance(lastSegment(normal(variable.name)), segment) <= 2)
  return near.slice(0, MAX_NEAR).map((variable) => variable.name)
}

type Resolution = { ok: true; variables: DebugVariable[] } | { ok: false; message: string }

/**
 * The variables a path names: one variable, or every member of a structure, an array or a block instance. A path may
 * leave out its leading segments: it then names the match nearest the root, when there is one only.
 */
export function resolveDebugPath(session: Session, path: string): Resolution {
  const wanted = normal(path)
  if (wanted === '') return { ok: false, message: 'a variable path is empty' }

  const groups = new Map<string, { exact: DebugVariable | undefined; members: Map<number, DebugVariable> }>()
  for (const [name, variable] of session.byName) {
    const at = segmentStart(name, wanted)
    if (at < 0) continue
    const prefix = name.slice(0, at)
    const group = groups.get(prefix) ?? { exact: undefined, members: new Map<number, DebugVariable>() }
    if (name.length === at + wanted.length) group.exact = variable
    else if (!variable.generated) group.members.set(variable.index, variable)
    groups.set(prefix, group)
  }

  const pick = (group: { exact: DebugVariable | undefined; members: Map<number, DebugVariable> }): DebugVariable[] =>
    group.exact ? [group.exact] : [...group.members.values()]

  const rooted = groups.get('')
  const choices = new Map<string, { prefix: string; variables: DebugVariable[] }>()
  for (const [prefix, group] of rooted ? [['', rooted] as const] : groups) {
    const variables = pick(group)
    if (variables.length === 0) continue
    const signature = variables
      .map((variable) => variable.index)
      .sort((a, b) => a - b)
      .join(',')
    if (!choices.has(signature)) choices.set(signature, { prefix, variables })
  }

  const depth = (prefix: string): number => prefix.split('.').length
  const shallowest = Math.min(...[...choices.values()].map((choice) => depth(choice.prefix)))
  const nearest = [...choices.values()].filter((choice) => depth(choice.prefix) === shallowest)
  if (nearest.length === 1) return { ok: true, variables: nearest[0].variables }
  if (nearest.length > 1) {
    const names = nearest.slice(0, MAX_NEAR).map((choice) => {
      const [first] = choice.variables
      return first.name.slice(0, choice.prefix.length + path.trim().length)
    })
    return { ok: false, message: `'${path}' names more than one variable; write the whole path: ${names.join(', ')}` }
  }
  const near = nearMatches(session, wanted)
  return {
    ok: false,
    message:
      near.length === 0
        ? `no variable '${path}' in this session; list them with openplc debug list`
        : `no variable '${path}' in this session; near matches: ${near.join(', ')}`,
  }
}

function resolveAll(session: Session, paths: string[], limit: number): Resolution {
  const variables = new Map<number, DebugVariable>()
  for (const path of paths) {
    const resolved = resolveDebugPath(session, path)
    if (!resolved.ok) return resolved
    for (const variable of resolved.variables) variables.set(variable.index, variable)
  }
  if (variables.size > limit) {
    return { ok: false, message: `${variables.size} variables is too many at once (at most ${limit}); name fewer` }
  }
  return { ok: true, variables: [...variables.values()] }
}

type Values = { ok: true; values: Map<number, string> } | { ok: false; reason: string }

/** Reads the current value of each variable from the target, as the debugger displays it. */
async function readValues(controls: AgentDebugger, session: Session, variables: DebugVariable[]): Promise<Values> {
  const values = new Map<number, string>()
  const byIndex = new Map(variables.map((variable) => [variable.index, variable]))
  let pending = [...byIndex.keys()]
  let size = Math.max(1, session.batchSize)
  while (pending.length > 0) {
    const batch = pending.slice(0, size)
    const result = await controls.readVariables(batch)
    if (!result.success) {
      if (result.error === 'ERROR_OUT_OF_MEMORY' && batch.length > 1) {
        size = Math.max(1, Math.floor(batch.length / 2))
        continue
      }
      return { ok: false, reason: result.error ?? 'the target did not answer' }
    }
    const walk = walkDebugResponse({
      requested: batch,
      payload: new Uint8Array(result.data ?? []),
      lastIndex: result.lastIndex,
      endian: session.endian,
      typeOf: (index) => {
        const variable = byIndex.get(index)
        return variable ? { type: variable.type, meta: variable } : undefined
      },
      emit: ({ index, value, meta }) => {
        const member = meta.enumValues?.find((each) => String(each.value) === value)
        values.set(index, member?.name ?? value)
      },
      onError: ({ index }) => {
        values.set(index, 'ERR')
      },
    })
    const consumed = walk.reachedEnd ? batch.length : walk.positionsConsumed
    if (consumed === 0) return { ok: false, reason: 'the target returned no data for the variables asked' }
    pending = pending.slice(consumed)
  }
  return { ok: true, values }
}

const table = (rows: string[][]): string => {
  const widths = rows.reduce<number[]>(
    (all, row) => row.map((cell, column) => Math.max(all[column] ?? 0, cell.length)),
    [],
  )
  return rows
    .map((row) =>
      row
        .map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column])))
        .join('  ')
        .trimEnd(),
    )
    .join('\n')
}

const describeTarget = (target: AgentDebugTarget): string =>
  `${target.board || 'no board selected'} (${target.simulator ? 'simulator' : 'real device'})`

const NO_SESSION = 'no debug session is open; start one with openplc debug open'

const UNAVAILABLE = 'unavailable: the debugger cannot be driven from here; the project workspace must be on screen'

/** The durations and counts a command line gives, or the problem with them. */
function milliseconds(label: string, text: string, min: number, max: number): number | string {
  let ns: bigint
  try {
    ns = parseDurationLiteral(text)
  } catch {
    return `${label} must be a duration such as T#500ms or T#2s, got '${text}'`
  }
  const ms = Number(ns / 1_000_000n)
  if (ms < min || ms > max) return `${label} must be between T#${min}ms and T#${max / 1000}s`
  return ms
}

function unknownFlag(args: ParsedArgs, allowed: readonly string[]): string | undefined {
  const flag = Object.keys(args.flags).find((key) => !allowed.includes(key))
  return flag === undefined ? undefined : `unknown option --${flag}`
}

/**
 * Asks the user to allow an action on a real device; the reason it may not go ahead, or undefined when it may. A
 * cancel closes the dialog still open and throws, whatever the user answers later.
 */
async function consentRefusal(
  signal: AbortSignal | undefined,
  action: string,
  title: string,
  message: string,
  label: string,
): Promise<string | undefined> {
  checkCancelled(signal)
  const consent = getAgentConsent()
  if (!consent) {
    return `refused: ${action} on a real device needs the user's confirmation, and this editor cannot ask for it here`
  }
  let allowed: boolean
  try {
    allowed = await unlessCancelled(signal, consent({ title, message, confirmLabel: label, signal }))
  } catch (error) {
    if (isCancelled(error)) throw error
    allowed = false
  }
  checkCancelled(signal)
  return allowed
    ? undefined
    : `the user declined: ${action} was not done. Do not try again; tell the user what you wanted to do and why.`
}

function pendingChanges(overlay: AgentOverlay): boolean {
  const state = overlay.liveStore().getState()
  return (
    overlay.hasPending() ||
    state.aiShell.textChanges.length > 0 ||
    state.aiShell.changeItems.length > 0 ||
    state.ai.pendingReview !== null
  )
}

const PENDING_REFUSAL =
  'the debugger runs the project as the user has it, and changes of yours are waiting for review, so the session ' +
  'would not run them. Ask the user to keep or undo them, then run openplc debug open again. Until then verify ' +
  'logic with openplc test and openplc scratch test.'

async function open(
  overlay: AgentOverlay,
  controls: AgentDebugger,
  verb: string,
  signal: AbortSignal | undefined,
): Promise<CommandOutput> {
  const store = overlay.liveStore()
  const target = controls.target()
  if (debugSessionOf(store)) {
    return ok(
      `A debug session is already open on ${describeTarget(target)}. It runs the build it started with; close it ` +
        'and open again to run the project as it is now.\n',
    )
  }
  if (pendingChanges(overlay)) return failure(PENDING_REFUSAL)
  if (!target.simulator) {
    const refusal = await consentRefusal(
      signal,
      'starting a debug session',
      'AI assistant: debug a real device',
      `The AI assistant wants to start a debug session on ${target.board || 'the selected device'}.\n\n` +
        'This is a real device, not the simulator. The assistant will read live values from it. It will ask you ' +
        'again before every force, start and stop.',
      'Start debugging',
    )
    if (refusal !== undefined) return failure(refusal)
  }
  const outcome = await controls.open()
  if (!outcome.ok) return failure(`${verb} failed: ${outcome.reason}`)
  const session = debugSessionOf(store)
  if (!session) return failure(`${verb} failed: the session closed as soon as it started`)
  return ok(
    `Debug session open on ${describeTarget(controls.target())}: ${session.variables.length} variables. It runs ` +
      'the project as the user has it, saved and built now. Read with openplc debug read; end with openplc debug close.\n',
  )
}

/** Releases every forced variable; the names released and the names the target kept forced. */
async function releaseAll(
  store: OpenPLCStore,
  controls: AgentDebugger,
  session: Session,
): Promise<{ released: string[]; kept: string[] }> {
  const released: string[] = []
  const kept: string[] = []
  for (const key of [...store.getState().workspace.debugForcedVariables.keys()]) {
    const variable = session.byName.get(normal(key))
    const index = store.getState().workspace.debugVariableIndexes.get(key) ?? variable?.index
    const name = variable?.name ?? key
    if (index !== undefined && (await controls.release({ key, index }))) released.push(name)
    else kept.push(name)
  }
  return { released, kept }
}

async function close(overlay: AgentOverlay, controls: AgentDebugger): Promise<CommandOutput> {
  const store = overlay.liveStore()
  const target = controls.target()
  const session = debugSessionOf(store)
  if (!session && !(target.simulator && target.plcState === 'RUNNING')) return ok('No debug session is open.\n')
  const forces = session ? await releaseAll(store, controls, session) : { released: [], kept: [] }
  const outcome = await controls.close()
  const notes =
    (forces.released.length > 0 ? `Released ${forces.released.join(', ')}. ` : '') +
    (forces.kept.length > 0 ? `STILL FORCED on the target: ${forces.kept.join(', ')}. ` : '')
  if (!outcome.ok) return failure(`${notes}close failed: ${outcome.reason}`.trim())
  const ended = target.simulator
    ? 'Debug session closed and the simulator stopped.'
    : 'Debug session closed; the PLC keeps its state.'
  return ok(`${notes}${ended}\n`, forces.kept.length > 0 ? 'openplc debug: some variables could not be released\n' : '')
}

async function status(overlay: AgentOverlay, controls: AgentDebugger): Promise<CommandOutput> {
  const store = overlay.liveStore()
  const target = controls.target()
  const session = debugSessionOf(store)
  const lines = [`Target: ${describeTarget(target)}`, `Session: ${session ? 'open' : 'closed'}`]
  lines.push(`PLC: ${target.plcState}`)
  if (session) {
    lines.push(`Variables: ${session.variables.length}`)
    const forced = [...session.forced].flatMap((index) => session.byIndex.get(index) ?? [])
    if (forced.length === 0) lines.push('Forced: none')
    else {
      const read = await readValues(controls, session, forced)
      lines.push('Forced:')
      for (const variable of forced) {
        const value = read.ok ? (read.values.get(variable.index) ?? '?') : '?'
        lines.push(`  ${variable.name} = ${value}`)
      }
    }
  } else if (pendingChanges(overlay)) {
    lines.push('Pending changes: waiting for review; a debug session cannot start until the user keeps or undoes them')
  }
  return ok(`${lines.join('\n')}\n`)
}

function list(session: Session, args: string[]): CommandOutput {
  const filter = normal(args[0] ?? '')
  // Every name `read` takes for a variable, the instance path (`seq0.Run.X`) as well as the POU path.
  const named = new Set<number>()
  for (const [name, variable] of session.byName) if (name.includes(filter)) named.add(variable.index)
  const found = session.variables.filter(
    (variable) =>
      !variable.generated && (filter === '' || normal(variable.name).includes(filter) || named.has(variable.index)),
  )
  if (found.length === 0) return failure(`no variable matches '${args[0] ?? ''}'`)
  const shown = found.slice(0, MAX_LISTED)
  const more =
    found.length > shown.length ? `\n(${found.length - shown.length} more; narrow with openplc debug list FILTER)` : ''
  return ok(`${table(shown.map((variable) => [variable.name, variable.type]))}${more}\n`)
}

async function read(controls: AgentDebugger, session: Session, args: string[]): Promise<CommandOutput> {
  const resolved = resolveAll(session, args, MAX_READ_VARIABLES)
  if (!resolved.ok) return failure(resolved.message)
  const values = await readValues(controls, session, resolved.variables)
  if (!values.ok) return failure(`read failed: ${values.reason}. Check the session with openplc debug status.`)
  const rows = resolved.variables.map((variable) => [
    variable.name,
    variable.type,
    `${values.values.get(variable.index) ?? '?'}${session.forced.has(variable.index) ? '  (forced)' : ''}`,
  ])
  return ok(`${table(rows)}\n`)
}

interface TracePlan {
  samples: number
  everyMs: number
  changesOnly: boolean
}

function tracePlan(args: ParsedArgs): TracePlan | string {
  const unknown = unknownFlag(args, ['for', 'samples', 'every', 'changes'])
  if (unknown !== undefined) return unknown
  const { for: duration, samples: count, every, changes } = args.flags
  if (duration !== undefined && count !== undefined) return 'give --for or --samples, not both'
  if (changes !== undefined && changes !== 'true') return '--changes takes no value'
  const everyMs = every === undefined ? DEFAULT_EVERY_MS : milliseconds('--every', every, MIN_EVERY_MS, MAX_DURATION_MS)
  if (typeof everyMs === 'string') return everyMs
  let samples: number
  if (count !== undefined) {
    samples = Number(count)
    if (!Number.isInteger(samples) || samples < 1) return '--samples must be a whole number of at least 1'
  } else {
    const forMs = duration === undefined ? DEFAULT_FOR_MS : milliseconds('--for', duration, everyMs, MAX_DURATION_MS)
    if (typeof forMs === 'string') return forMs
    samples = Math.floor(forMs / everyMs) + 1
  }
  if (samples > MAX_TRACE_SAMPLES) {
    return `${samples} samples is too many (at most ${MAX_TRACE_SAMPLES}); raise --every or shorten the trace`
  }
  if ((samples - 1) * everyMs > MAX_DURATION_MS) return `a trace lasts at most T#${MAX_DURATION_MS / 1000}s`
  return { samples, everyMs, changesOnly: changes === 'true' }
}

async function trace(
  controls: AgentDebugger,
  session: Session,
  paths: string[],
  plan: TracePlan,
  signal: AbortSignal | undefined,
): Promise<CommandOutput> {
  const resolved = resolveAll(session, paths, MAX_TRACE_VARIABLES)
  if (!resolved.ok) return failure(resolved.message)
  const variables = resolved.variables

  const rows: string[][] = [['t_ms', ...variables.map((variable) => variable.name)]]
  const started = Date.now()
  let previous: string[] | undefined
  let dropped: string | undefined
  let taken = 0
  for (let sample = 0; sample < plan.samples; sample++) {
    const due = started + sample * plan.everyMs
    const wait = due - Date.now()
    if (wait > 0) await cancellableSleep(wait, signal)
    const at = Date.now() - started
    const values = await readValues(controls, session, variables)
    if (!values.ok) {
      dropped = values.reason
      break
    }
    taken += 1
    const row = variables.map((variable) => values.values.get(variable.index) ?? '?')
    const changed = previous === undefined || row.some((value, column) => value !== previous?.[column])
    if (!plan.changesOnly || changed || sample === plan.samples - 1) rows.push([String(at), ...row])
    previous = row
  }
  if (taken === 0) {
    return failure(`trace failed: ${dropped ?? 'no sample'}. Check the session with openplc debug status.`)
  }
  const summary = plan.changesOnly ? `\n(${taken} samples; rows where a value changed, and the last)` : ''
  return ok(
    `${table(rows)}${summary}\n`,
    dropped === undefined ? '' : `openplc debug: the trace stopped after ${taken} samples: ${dropped}\n`,
  )
}

async function force(
  controls: AgentDebugger,
  session: Session,
  path: string,
  value: string,
  signal: AbortSignal | undefined,
): Promise<CommandOutput> {
  const resolved = resolveDebugPath(session, path)
  if (!resolved.ok) return failure(resolved.message)
  if (resolved.variables.length !== 1) {
    return failure(`'${path}' has ${resolved.variables.length} members; force one variable at a time`)
  }
  const [variable] = resolved.variables
  let bytes: Uint8Array
  try {
    bytes = encodeForceValue(value, variable.type, variable.enumValues)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return failure(`${variable.name} is ${variable.type}: ${reason}`, 2)
  }
  const target = controls.target()
  if (!target.simulator) {
    const refusal = await consentRefusal(
      signal,
      `forcing ${variable.name}`,
      'AI assistant: force a variable',
      `The AI assistant wants to force ${variable.name} (${variable.type}) to ${value} on ` +
        `${target.board || 'the connected device'}.\n\nThis is a real device. A forced value overrides the program ` +
        'and can switch real outputs and move machinery. It stays forced until it is released.',
      'Force',
    )
    if (refusal !== undefined) return failure(refusal)
  }
  const forced = await controls.force(
    { key: variable.key, index: variable.index, type: variable.type },
    bytes,
    isForcedValueHigh(value),
  )
  if (!forced) return failure(`the target did not accept the force of ${variable.name}`)
  const now = await readValues(controls, session, [variable])
  const reads = now.ok ? ` It reads ${now.values.get(variable.index) ?? '?'} now.` : ''
  return ok(`Forced ${variable.name} (${variable.type}) to ${value}.${reads} Release it with openplc debug release.\n`)
}

/** What `release` is asked to release: everything, or the paths given; or the problem with its arguments. */
function releasePlan(argv: string[]): { all: boolean; paths: string[] } | string | undefined {
  const args = parseArgs(argv)
  const unknown = unknownFlag(args, ['all'])
  if (unknown !== undefined) return unknown
  if (args.flags.all !== undefined) {
    if (args.flags.all !== 'true' || args.positional.length > 0) return '--all takes no variable'
    return { all: true, paths: [] }
  }
  return args.positional.length === 0 ? undefined : { all: false, paths: args.positional }
}

async function release(
  store: OpenPLCStore,
  controls: AgentDebugger,
  session: Session,
  plan: { all: boolean; paths: string[] },
): Promise<CommandOutput> {
  if (plan.all) {
    const { released, kept } = await releaseAll(store, controls, session)
    if (kept.length > 0) return failure(`the target did not release: ${kept.join(', ')}`)
    return ok(released.length === 0 ? 'Nothing was forced.\n' : `Released ${released.join(', ')}.\n`)
  }
  const resolved = resolveAll(session, plan.paths, MAX_READ_VARIABLES)
  if (!resolved.ok) return failure(resolved.message)
  const forcedKeys = new Map<number, string>()
  const workspace = store.getState().workspace
  for (const key of workspace.debugForcedVariables.keys()) {
    const index = workspace.debugVariableIndexes.get(key) ?? session.byName.get(normal(key))?.index
    if (index !== undefined) forcedKeys.set(index, key)
  }
  const kept: string[] = []
  for (const variable of resolved.variables) {
    const key = forcedKeys.get(variable.index) ?? variable.key
    if (!(await controls.release({ key, index: variable.index }))) kept.push(variable.name)
  }
  if (kept.length > 0) return failure(`the target did not release: ${kept.join(', ')}`)
  return ok(`Released ${resolved.variables.map((variable) => variable.name).join(', ')}.\n`)
}

async function setPlcState(
  controls: AgentDebugger,
  wanted: 'RUNNING' | 'STOPPED',
  signal: AbortSignal | undefined,
): Promise<CommandOutput> {
  const target = controls.target()
  const verb = wanted === 'RUNNING' ? 'start' : 'stop'
  if (!target.plcStateControl) return failure(`${target.board || 'this target'} has no start and stop from the editor`)
  const refusal = await consentRefusal(
    signal,
    wanted === 'RUNNING' ? 'starting the PLC' : 'stopping the PLC',
    `AI assistant: ${verb} the PLC`,
    `The AI assistant wants to ${verb} the PLC program on ${target.board || 'the connected device'}.\n\n` +
      (wanted === 'RUNNING'
        ? 'This is a real device. Starting the program lets it drive its outputs.'
        : 'This is a real device. Stopping the program stops whatever it controls.'),
    wanted === 'RUNNING' ? 'Start PLC' : 'Stop PLC',
  )
  if (refusal !== undefined) return failure(refusal)
  const outcome = await controls.setPlcState(wanted)
  if (!outcome.ok) return failure(`${verb} failed: ${outcome.reason}`)
  return ok(`The PLC program is ${wanted === 'RUNNING' ? 'running' : 'stopped'}.\n`)
}

async function wait(args: string[], signal: AbortSignal | undefined): Promise<CommandOutput> {
  if (args.length !== 1) return usage('wait')
  const ms = milliseconds('the duration', args[0], 1, MAX_DURATION_MS)
  if (typeof ms === 'string') return usage('wait', ms)
  await cancellableSleep(ms, signal)
  return ok(`Waited ${ms} ms.\n`)
}

async function run(overlay: AgentOverlay, argv: string[], signal: AbortSignal | undefined): Promise<CommandOutput> {
  const [verb, ...rest] = argv
  if (verb === undefined) return failure(`usage:\n  ${DEBUG_HELP.map((line) => `openplc ${line}`).join('\n  ')}`, 2)
  if (verb === 'wait') return wait(rest, signal)
  const known = ['open', 'close', 'status', 'list', 'read', 'trace', 'force', 'release', 'start', 'stop']
  if (!known.includes(verb)) {
    return failure(`no command 'debug ${verb}'\n  ${DEBUG_HELP.map((line) => `openplc ${line}`).join('\n  ')}`, 2)
  }
  const sessionless = verb === 'open' || verb === 'close' || verb === 'status' || verb === 'start' || verb === 'stop'
  if (sessionless && rest.length > 0) return usage(verb)
  if (verb === 'list' && rest.length > 1) return usage(verb)
  if (verb === 'read' && (rest.length === 0 || rest.some((arg) => arg.startsWith('--')))) return usage(verb)
  if (verb === 'force' && rest.length !== 2) return usage(verb)
  const traced = parseArgs(rest)
  const tracing = verb === 'trace' ? tracePlan(traced) : undefined
  if (verb === 'trace' && traced.positional.length === 0) return usage(verb)
  if (typeof tracing === 'string') return usage(verb, tracing)
  const releasing = verb === 'release' ? releasePlan(rest) : undefined
  if (verb === 'release' && (releasing === undefined || typeof releasing === 'string')) return usage(verb, releasing)

  const found = getAgentDebugger()
  if (!found) return failure(UNAVAILABLE)
  const controls = guarded(found, signal)
  const store = overlay.liveStore()

  if (sessionless) {
    if (verb === 'status') return status(overlay, controls)
    const simulator = controls.target().simulator
    if (verb === 'open' || (verb === 'start' && simulator)) return open(overlay, controls, verb, signal)
    if (verb === 'close' || (verb === 'stop' && simulator)) return close(overlay, controls)
    return setPlcState(controls, verb === 'start' ? 'RUNNING' : 'STOPPED', signal)
  }

  const session = debugSessionOf(store)
  if (!session) return failure(NO_SESSION)
  if (verb === 'list') return list(session, rest)
  if (verb === 'read') return read(controls, session, rest)
  if (tracing !== undefined) return trace(controls, session, traced.positional, tracing, signal)
  if (verb === 'force') return force(controls, session, rest[0], rest[1], signal)
  if (typeof releasing === 'object') return release(store, controls, session, releasing)
  return usage(verb)
}

/**
 * Runs `openplc debug`: drives the debug session the user sees, on the project as the user has it. Reads go straight
 * to the target; forces are marked in the session, so the debugger shows them. Once `signal` aborts it does nothing
 * further and throws `CommandCancelled`.
 */
export async function runDebugCommand(
  overlay: AgentOverlay,
  argv: string[],
  signal?: AbortSignal,
): Promise<CommandOutput> {
  try {
    return await run(overlay, argv, signal)
  } catch (error) {
    if (isCancelled(error)) throw error
    return failure(`failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}
