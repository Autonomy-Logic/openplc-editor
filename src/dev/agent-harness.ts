/**
 * Development only. Connects the open editor to a local agent harness relay, which runs the agent
 * outside the browser and sends its shell commands here.
 */
import { appStore } from '../composition-root'
import { buildAgentPrompt } from '../frontend/services/ai-shell/agent-prompt'
import { agentShellSession, endAgentShellSession } from '../frontend/services/ai-shell/session'
import { newUuid } from '../frontend/utils/new-uuid'
import {
  type AgentTurnEvent,
  type AgentTurnRunner,
  type AgentTurnUsage,
  setAgentTurnRunner,
} from '../middleware/shared/ports/agent-turn-runner'

const RETRY_MS = 2000
// How long a stopped turn waits for the relay to report what it used; the relay gives the agent 5 s to stop.
const STOP_REPORT_MS = 8000

interface HarnessRequest {
  id: string
  op: string
  command?: string
  /** With `prompt`: whether the agent has the web tools. */
  web?: boolean
}

function parseRequest(data: unknown): HarnessRequest | null {
  if (typeof data !== 'string') return null
  let value: unknown
  try {
    value = JSON.parse(data)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const id: unknown = Reflect.get(value, 'id')
  const op: unknown = Reflect.get(value, 'op')
  const command: unknown = Reflect.get(value, 'command')
  if (typeof id !== 'string' || typeof op !== 'string') return null
  const web = Reflect.get(value, 'web') === true
  return typeof command === 'string' ? { id, op, command, web } : { id, op, web }
}

const STOPPED_TURN_EXEC = {
  stdout: '',
  stderr: 'openplc: the turn was stopped; the command did not run\n',
  exitCode: 124,
}

/** True while every open turn is stopping: a command arriving then comes from a stopped turn. */
const onlyStoppedTurns = (turns: Map<string, OpenTurn>): boolean =>
  turns.size > 0 && [...turns.values()].every((turn) => turn.stopping)

async function answer(request: HarnessRequest, turns: Map<string, OpenTurn>): Promise<object> {
  switch (request.op) {
    case 'exec':
      if (onlyStoppedTurns(turns)) return STOPPED_TURN_EXEC
      return agentShellSession(appStore).run(request.command ?? '')
    case 'prompt': {
      const session = agentShellSession(appStore)
      return {
        prompt: buildAgentPrompt(appStore, session.shell.skills, { web: request.web }),
        skills: session.shell.skills.version,
      }
    }
    case 'reset':
      endAgentShellSession(appStore)
      return { ok: true }
    default:
      return { error: `unknown operation '${request.op}'` }
  }
}

interface OpenTurn {
  push: (event: AgentTurnEvent) => void
  /** Set once the turn's signal aborts; its shell commands are no longer run. */
  stopping: boolean
}

function parseTurnEvent(value: unknown): AgentTurnEvent | null {
  if (typeof value !== 'object' || value === null) return null
  const type: unknown = Reflect.get(value, 'type')
  const text: unknown = Reflect.get(value, 'text')
  const command: unknown = Reflect.get(value, 'command')
  const message: unknown = Reflect.get(value, 'message')
  const note: unknown = Reflect.get(value, 'note')
  if (type === 'text' && typeof text === 'string') return { type, text }
  if (type === 'command' && typeof command === 'string') {
    const description: unknown = Reflect.get(value, 'description')
    return typeof description === 'string' ? { type, command, description } : { type, command }
  }
  if (type === 'activity') {
    const description: unknown = Reflect.get(value, 'description')
    return typeof description === 'string' ? { type, description } : null
  }
  if (type === 'error' && typeof message === 'string') return { type, message }
  if (type === 'done') {
    const usage = parseUsage(Reflect.get(value, 'usage'))
    return { type, ...(typeof note === 'string' ? { note } : {}), ...(usage ? { usage } : {}) }
  }
  return null
}

function parseUsage(value: unknown): AgentTurnUsage | null {
  if (typeof value !== 'object' || value === null) return null
  const costUsd: unknown = Reflect.get(value, 'costUsd')
  const tokens: unknown = Reflect.get(value, 'tokens')
  return typeof costUsd === 'number' && typeof tokens === 'number' ? { costUsd, tokens } : null
}

/** An agent event of a chat turn, as the relay sends it; null for any other message. */
function parseTurnMessage(data: unknown): { turn: string; event: AgentTurnEvent } | null {
  if (typeof data !== 'string') return null
  let value: unknown
  try {
    value = JSON.parse(data)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null || Reflect.get(value, 'type') !== 'event') return null
  const turn: unknown = Reflect.get(value, 'turn')
  const event = parseTurnEvent(Reflect.get(value, 'event'))
  return typeof turn === 'string' && event ? { turn, event } : null
}

/** A chat turn run by the harness: the prompt goes out on the socket and the agent's events come back on it. */
function turnRunner(socket: WebSocket, turns: Map<string, OpenTurn>): AgentTurnRunner {
  return async function* (prompt, { signal, fresh, attachments = [] }) {
    const turn = newUuid()
    const queue: AgentTurnEvent[] = []
    let wake: (() => void) | undefined
    const open: OpenTurn = {
      push: (event) => {
        queue.push(event)
        wake?.()
      },
      stopping: false,
    }
    turns.set(turn, open)
    let giveUp: ReturnType<typeof setTimeout> | undefined
    const stopNow = (): void => {
      queue.push({ type: 'done', note: 'Stopped.' })
      wake?.()
    }
    // The relay ends a cancelled turn with its own `done`, which carries the usage; without a relay nothing will.
    const stop = (): void => {
      open.stopping = true
      if (socket.readyState !== WebSocket.OPEN) {
        stopNow()
        return
      }
      socket.send(JSON.stringify({ type: 'cancel', turn }))
      giveUp = setTimeout(stopNow, STOP_REPORT_MS)
    }
    signal.addEventListener('abort', stop, { once: true })
    socket.send(JSON.stringify({ type: 'turn', turn, prompt, fresh, attachments }))
    try {
      for (;;) {
        const event = queue.shift()
        if (!event) {
          await new Promise<void>((resolve) => (wake = resolve))
          continue
        }
        yield event
        if (event.type === 'done') return
      }
    } finally {
      signal.removeEventListener('abort', stop)
      if (giveUp !== undefined) clearTimeout(giveUp)
      turns.delete(turn)
    }
  }
}

/** Opens the chat panel without the assistant's setup, which a local build has no account for. */
function openChat(): void {
  const actions = appStore.getState().aiActions
  actions.setAIEnabled(true)
  actions.setAIConsented(true)
  actions.setChatOpen(true)
}

/** Keeps a socket open to the harness relay at `url`, reconnecting while the page lives. */
export function startAgentHarness(url: string): void {
  const connect = (): void => {
    const socket = new WebSocket(url)
    const turns = new Map<string, OpenTurn>()
    socket.onopen = () => {
      console.info(`[agent-harness] connected to ${url}`)
      setAgentTurnRunner(turnRunner(socket, turns))
      openChat()
    }
    socket.onmessage = (event) => {
      const data: unknown = event.data
      const turnMessage = parseTurnMessage(data)
      if (turnMessage) {
        turns.get(turnMessage.turn)?.push(turnMessage.event)
        return
      }
      const request = parseRequest(data)
      if (!request) return
      answer(request, turns).then(
        (reply) => socket.send(JSON.stringify({ id: request.id, ...reply })),
        (error: unknown) =>
          socket.send(
            JSON.stringify({ id: request.id, error: error instanceof Error ? error.message : String(error) }),
          ),
      )
    }
    socket.onclose = () => {
      setAgentTurnRunner(null)
      for (const turn of turns.values()) {
        turn.push({ type: 'error', message: 'the agent harness disconnected' })
        turn.push({ type: 'done' })
      }
      setTimeout(connect, RETRY_MS)
    }
  }
  connect()
}
