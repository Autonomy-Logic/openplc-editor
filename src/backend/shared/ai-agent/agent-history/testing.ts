/**
 * Test support for agent history stores: an in-memory `AgentHistoryFiles`, an in-memory Edge, and the contract every
 * store implementation must meet. Framework-free, so Jest and Vitest suites both run the same cases.
 */
import type {
  AgentConversation,
  AgentHistoryCloud,
  AgentHistoryFileInfo,
  AgentHistoryFiles,
  AgentHistoryStore,
  AgentHistoryTranscript,
} from '../../../../middleware/shared/ports/agent-history'

/** Files in a map; `modifiedAt` comes from `now`. */
export function createMemoryAgentHistoryFiles(now: () => number = Date.now): AgentHistoryFiles & {
  paths: () => string[]
} {
  const files = new Map<string, { data: Uint8Array; modifiedAt: number }>()
  const under = (path: string, folder: string): boolean => folder === '' || path.startsWith(`${folder}/`)
  return {
    read: (path) => Promise.resolve(files.get(path)?.data.slice() ?? null),
    write: (path, data) => {
      files.set(path, { data: data.slice(), modifiedAt: now() })
      return Promise.resolve()
    },
    remove: (path) => {
      files.delete(path)
      return Promise.resolve()
    },
    removeTree: (folder) => {
      for (const path of [...files.keys()]) if (under(path, folder)) files.delete(path)
      return Promise.resolve()
    },
    list: (folder) =>
      Promise.resolve(
        [...files.entries()]
          .filter(([path]) => under(path, folder))
          .map(
            ([path, file]): AgentHistoryFileInfo => ({ path, bytes: file.data.length, modifiedAt: file.modifiedAt }),
          ),
      ),
    paths: () => [...files.keys()].sort(),
  }
}

interface CloudMessage {
  id: string
  role: 'user' | 'assistant'
  content: unknown
  createdAt: string
}

interface CloudConversation {
  id: string
  projectId: string
  title: string
  updatedAt: string
  messages: CloudMessage[]
}

/** Edge's agent conversations of one user, in memory. `seed` stores what Edge would after the turns. */
export function createMemoryAgentHistoryCloud(): AgentHistoryCloud & {
  seed: (projectId: string, conversation: AgentConversation) => void
} {
  const conversations = new Map<string, CloudConversation>()
  const find = (id: string): CloudConversation => {
    const found = conversations.get(id)
    if (!found) throw new Error('Not found')
    return found
  }
  return {
    seed(projectId, conversation) {
      conversations.set(conversation.id, {
        id: conversation.id,
        projectId,
        title: conversation.title,
        updatedAt: new Date(conversation.updatedAt).toISOString(),
        messages: conversation.messages.map((message) => ({
          id: message.id,
          role: message.role,
          content: [{ type: 'text', text: message.content }],
          createdAt: new Date(message.timestamp).toISOString(),
        })),
      })
    },
    list: ({ projectId }) =>
      Promise.resolve(
        [...conversations.values()]
          .filter((conversation) => conversation.projectId === projectId)
          .map(({ id, title, updatedAt }) => ({ id, title, updatedAt })),
      ),
    get: (id) => {
      const { title, updatedAt, messages } = find(id)
      return Promise.resolve({ id, title, updatedAt, messages })
    },
    rename: (id, title) => {
      find(id).title = title
      return Promise.resolve({ id, title })
    },
    remove: (id) => {
      conversations.delete(id)
      return Promise.resolve()
    },
    clear: ({ projectId }) => {
      for (const [id, conversation] of conversations) if (conversation.projectId === projectId) conversations.delete(id)
      return Promise.resolve()
    },
  }
}

/** A conversation as the chat would store it. */
export function sampleConversation(id: string, at: number, title = `Chat ${id}`): AgentConversation {
  return {
    id,
    title,
    createdAt: at,
    updatedAt: at,
    tier: 'medium',
    messages: [
      { id: `${id}-u`, role: 'user', content: `${title}: make a timer`, timestamp: at },
      { id: `${id}-a`, role: 'assistant', content: 'Done.', timestamp: at + 1 },
    ],
  }
}

export const SAMPLE_TRANSCRIPT: AgentHistoryTranscript = {
  sessionId: 'sess-1',
  data: 'H4sIAAAAAAAAA0tMSgYAwkEkNQMAAAA=',
}

/** What the contract needs of one implementation. */
export interface AgentHistoryStoreSubject {
  /** A store of the project `project` (the same name gives the same project). */
  open: (project: string) => AgentHistoryStore
  /** Stores a conversation the way it gets into this kind of store: `save` for a client store, Edge for a cloud one. */
  put: (store: AgentHistoryStore, project: string, conversation: AgentConversation) => Promise<void>
  /** Whether the store keeps transcripts (client stores do). */
  keepsTranscripts: boolean
}

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(message)
}

function same(actual: unknown, expected: unknown, message: string): void {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  check(a === b, `${message}: expected ${b}, got ${a}`)
}

const visible = (conversation: AgentConversation | null) =>
  conversation?.messages.map(({ id, role, content, timestamp }) => ({ id, role, content, timestamp })) ?? null

/** The behaviour every `AgentHistoryStore` shares, as named cases. */
export const agentHistoryStoreContract: ReadonlyArray<{
  name: string
  run: (subject: AgentHistoryStoreSubject) => Promise<void>
}> = [
  {
    name: 'starts empty and knows no conversation',
    async run({ open }) {
      const store = open('alpha')
      same(await store.list(), [], 'list')
      same(await store.get('nothing'), null, 'get')
    },
  },
  {
    name: 'lists the stored conversations newest first and gives back their visible chat',
    async run({ open, put }) {
      const store = open('alpha')
      const older = sampleConversation('c1', 1_000_000)
      const newer = sampleConversation('c2', 2_000_000)
      await put(store, 'alpha', older)
      await put(store, 'alpha', newer)
      same(
        await store.list(),
        [
          { id: 'c2', title: newer.title, updatedAt: newer.updatedAt },
          { id: 'c1', title: older.title, updatedAt: older.updatedAt },
        ],
        'list',
      )
      const read = await store.get('c1')
      check(read !== null, 'get found nothing')
      same(read?.title, older.title, 'title')
      same(visible(read), visible(older), 'messages')
    },
  },
  {
    name: 'keeps the transcript of a client conversation, and none for a cloud one',
    async run({ open, keepsTranscripts }) {
      const store = open('alpha')
      await store.save(sampleConversation('c1', 1_000_000), SAMPLE_TRANSCRIPT)
      same(await store.transcript('c1'), keepsTranscripts ? SAMPLE_TRANSCRIPT : null, 'transcript')
      same(await store.transcript('other'), null, 'unknown transcript')
    },
  },
  {
    name: 'renames a conversation',
    async run({ open, put }) {
      const store = open('alpha')
      await put(store, 'alpha', sampleConversation('c1', 1_000_000))
      await store.rename('c1', 'Pump control')
      same(
        (await store.list()).map((summary) => summary.title),
        ['Pump control'],
        'titles',
      )
      same((await store.get('c1'))?.title, 'Pump control', 'title')
    },
  },
  {
    name: 'deletes one conversation and keeps the others',
    async run({ open, put, keepsTranscripts }) {
      const store = open('alpha')
      await put(store, 'alpha', sampleConversation('c1', 1_000_000))
      await put(store, 'alpha', sampleConversation('c2', 2_000_000))
      if (keepsTranscripts) await store.save(sampleConversation('c1', 1_000_000), SAMPLE_TRANSCRIPT)
      await store.remove('c1')
      same(
        (await store.list()).map((summary) => summary.id),
        ['c2'],
        'ids',
      )
      same(await store.get('c1'), null, 'deleted get')
      same(await store.transcript('c1'), null, 'deleted transcript')
    },
  },
  {
    name: "clears one project's history and leaves another project's alone",
    async run({ open, put }) {
      const alpha = open('alpha')
      const beta = open('beta')
      await put(alpha, 'alpha', sampleConversation('a1', 1_000_000))
      await put(alpha, 'alpha', sampleConversation('a2', 2_000_000))
      await put(beta, 'beta', sampleConversation('b1', 3_000_000))
      same(
        (await beta.list()).map((summary) => summary.id),
        ['b1'],
        'beta before',
      )
      await alpha.clear()
      same(await alpha.list(), [], 'alpha after')
      same(
        (await beta.list()).map((summary) => summary.id),
        ['b1'],
        'beta after',
      )
    },
  },
]
