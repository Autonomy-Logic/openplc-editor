/**
 * The client agent history: conversations the editor keeps itself, in the byte storage its platform gives it.
 *
 * Layout, relative to the history root:
 *   <user>/index.json                                   projects seen: hash -> location, name, lastSeen, missingSince
 *   <user>/<projectHash>/conversations/<id>.json        visible chat (`StoredConversation`)
 *   <user>/<projectHash>/conversations/<id>.jsonl.gz    agent transcript, gzip bytes as the runner sent them
 * `<projectHash>` is the SHA-256 of the project's normalised location.
 */
import type {
  AgentConversation,
  AgentConversationSummary,
  AgentHistoryFileInfo,
  AgentHistoryMechanisms,
  AgentHistoryScope,
  AgentHistoryStore,
  AgentHistoryTranscript,
} from '../../../../middleware/shared/ports/agent-history'
import {
  base64ToBytes,
  bytesToBase64,
  fromUtf8,
  sha256Hex,
  sha256HexOfBytes,
  utf8,
} from '../../../../middleware/shared/utils/agent-history/bytes'
import { type HistoryIndex, parseHistoryIndex, parseStoredConversation } from './stored-conversation'

const DAY_MS = 24 * 60 * 60 * 1000
const MEGABYTE = 1024 * 1024
/** A project whose location has been gone this long loses its history. */
export const ORPHAN_AFTER_MS = 30 * DAY_MS

const SEGMENT = /^[A-Za-z0-9_-]{1,64}$/
const NO_ACCOUNT = 'no-account'
const CHAT = '.json'
const TRANSCRIPT = '.jsonl.gz'

/** The location a project is keyed by: separators unified, no trailing separator or `project.json`. */
export function normaliseLocation(location: string): string {
  let path = location.trim().replace(/\\/g, '/')
  const unc = path.startsWith('//')
  path = path.replace(/\/{2,}/g, '/')
  if (unc) path = `/${path}`
  path = path.replace(/\/project\.json$/i, '')
  if (path.length > 1) path = path.replace(/\/+$/, '')
  // Windows paths are case-insensitive.
  if (/^[A-Za-z]:\//.test(path) || unc) path = path.toLowerCase()
  return path
}

/** The folder of one user: the account id when it is a plain id, else a hash of it. */
export async function userFolder(userId: string | null): Promise<string> {
  const id = userId ?? NO_ACCOUNT
  return SEGMENT.test(id) ? id : `u-${(await sha256Hex(id)).slice(0, 40)}`
}

export function projectHash(location: string): Promise<string> {
  return sha256Hex(normaliseLocation(location))
}

function checkId(id: string): void {
  if (!SEGMENT.test(id)) throw new Error(`Invalid conversation id: ${id}`)
}

interface StoredConversationGroup {
  /** `<projectHash>/conversations/<id>` relative to the user's folder. */
  key: string
  paths: string[]
  bytes: number
  /** When the chat file was written (it is written last on every save), else the newest of its files. */
  modifiedAt: number
}

/** Groups the user's files by conversation; anything else under the folder is left alone. */
function conversationsOf(files: readonly AgentHistoryFileInfo[], userDir: string): StoredConversationGroup[] {
  const groups = new Map<string, StoredConversationGroup & { chatAt: number | null }>()
  for (const file of files) {
    const relative = file.path.slice(userDir.length + 1)
    const match = /^([0-9a-f]{64}\/conversations\/[A-Za-z0-9_-]{1,64})(\.json|\.jsonl\.gz)$/.exec(relative)
    if (!match) continue
    const key = match[1]
    const group = groups.get(key) ?? { key, paths: [], bytes: 0, modifiedAt: 0, chatAt: null }
    group.paths.push(file.path)
    group.bytes += file.bytes
    group.modifiedAt = Math.max(group.modifiedAt, file.modifiedAt)
    if (match[2] === CHAT) group.chatAt = file.modifiedAt
    groups.set(key, group)
  }
  return [...groups.values()].map(({ chatAt, ...group }) => ({ ...group, modifiedAt: chatAt ?? group.modifiedAt }))
}

export function createClientAgentHistoryStore(
  mechanisms: Pick<AgentHistoryMechanisms, 'files' | 'localProjectLocation' | 'locationExists' | 'now'>,
  scope: AgentHistoryScope,
): AgentHistoryStore {
  const { files } = mechanisms
  const now = mechanisms.now ?? Date.now
  const location = mechanisms.localProjectLocation(scope.projectPath, scope.projectName)
  const folders = (async () => {
    const user = await userFolder(scope.userId)
    const hash = await projectHash(location)
    return { user, hash, conversations: `${user}/${hash}/conversations` }
  })()

  const chatPath = async (id: string): Promise<string> => {
    checkId(id)
    return `${(await folders).conversations}/${id}${CHAT}`
  }
  const transcriptPath = async (id: string): Promise<string> => {
    checkId(id)
    return `${(await folders).conversations}/${id}${TRANSCRIPT}`
  }

  const readIndex = async (user: string): Promise<HistoryIndex> => {
    const bytes = await files.read(`${user}/index.json`)
    return parseHistoryIndex(bytes ? fromUtf8(bytes) : null)
  }
  const writeIndex = (user: string, index: HistoryIndex): Promise<void> =>
    files.write(`${user}/index.json`, utf8(JSON.stringify(index)))

  /** Records this project as seen; with `sweep`, removes the history of projects whose location is gone for good. */
  const touchIndex = async (sweep: boolean): Promise<void> => {
    const { user, hash } = await folders
    const index = await readIndex(user)
    const at = now()
    index.projects[hash] = { location: normaliseLocation(location), name: scope.projectName, lastSeen: at }
    const exists = mechanisms.locationExists
    if (sweep && exists) {
      for (const [other, entry] of Object.entries(index.projects)) {
        if (other === hash) continue
        const found = await exists(entry.location).catch(() => true)
        // Present, or cannot be told now (its drive is not mounted): the 30 days count only while it is known gone.
        if (found !== false) {
          delete entry.missingSince
          continue
        }
        entry.missingSince ??= at
        if (at - entry.missingSince > ORPHAN_AFTER_MS) {
          await files.removeTree(`${user}/${other}`)
          delete index.projects[other]
        }
      }
    }
    await writeIndex(user, index)
  }

  /**
   * The plan limits over every project of the user in this storage: expired conversations first, then the oldest
   * while over the count or the size, whichever project holds them. `keep` (this project's) is never removed; with
   * `spareNewest`, neither is the newest conversation.
   */
  const enforceLimits = async (keep: string | undefined, spareNewest: boolean): Promise<void> => {
    const { maxConversations, maxMegabytes, retentionDays } = scope.limits
    if (maxConversations === null && maxMegabytes === null && retentionDays === null) return
    const { user, hash } = await folders
    const kept = keep !== undefined && SEGMENT.test(keep) ? `${hash}/conversations/${keep}` : undefined
    const at = now()
    const groups = conversationsOf(await files.list(user), user).sort((a, b) => a.modifiedAt - b.modifiedAt)
    const drop = async (group: StoredConversationGroup): Promise<void> => {
      for (const path of group.paths) await files.remove(path)
    }
    const remaining: StoredConversationGroup[] = []
    for (const group of groups) {
      if (retentionDays !== null && group.key !== kept && at - group.modifiedAt > retentionDays * DAY_MS) {
        await drop(group)
      } else {
        remaining.push(group)
      }
    }
    let count = remaining.length
    let bytes = remaining.reduce((sum, group) => sum + group.bytes, 0)
    const newest = remaining[remaining.length - 1]?.key
    const spared = new Set([kept, spareNewest ? newest : undefined])
    const over = (): boolean =>
      (maxConversations !== null && count > maxConversations) ||
      (maxMegabytes !== null && bytes > maxMegabytes * MEGABYTE)
    for (const group of remaining) {
      if (!over()) break
      if (spared.has(group.key)) continue
      await drop(group)
      count -= 1
      bytes -= group.bytes
    }
  }

  /** The limits only ever delete; a failure leaves the history as it is and never fails a save or a listing. */
  const applyLimits = (keep: string | undefined, spareNewest: boolean): Promise<void> =>
    enforceLimits(keep, spareNewest).catch(() => undefined)

  const readConversation = async (id: string): Promise<AgentConversation | null> => {
    const bytes = await files.read(await chatPath(id))
    return bytes ? (parseStoredConversation(fromUtf8(bytes))?.conversation ?? null) : null
  }

  return {
    location: { storage: 'client' },

    async list(keep?: string): Promise<AgentConversationSummary[]> {
      await touchIndex(true)
      await applyLimits(keep, true)
      const { conversations } = await folders
      const summaries: AgentConversationSummary[] = []
      for (const file of await files.list(conversations)) {
        const match = /\/([A-Za-z0-9_-]{1,64})\.json$/.exec(file.path)
        if (!match) continue
        const stored = await readConversation(match[1])
        if (stored) summaries.push({ id: stored.id, title: stored.title, updatedAt: stored.updatedAt })
      }
      return summaries.sort((a, b) => b.updatedAt - a.updatedAt)
    },

    get: readConversation,

    /** Null unless the transcript is the one the chat file names: a save cut short leaves the pair unmatched. */
    async transcript(id: string): Promise<AgentHistoryTranscript | null> {
      const chat = await files.read(await chatPath(id))
      const stored = chat ? parseStoredConversation(fromUtf8(chat)) : null
      if (!stored?.transcriptSessionId || !stored.transcriptSha256) return null
      const bytes = await files.read(await transcriptPath(id))
      if (!bytes || bytes.length === 0 || (await sha256HexOfBytes(bytes)) !== stored.transcriptSha256) return null
      return { sessionId: stored.transcriptSessionId, data: bytesToBase64(bytes) }
    },

    async save(conversation: AgentConversation, transcript?: AgentHistoryTranscript): Promise<void> {
      const path = await chatPath(conversation.id)
      let named: { transcriptSessionId: string; transcriptSha256: string } | null = null
      if (transcript) {
        const bytes = base64ToBytes(transcript.data)
        await files.write(await transcriptPath(conversation.id), bytes)
        named = { transcriptSessionId: transcript.sessionId, transcriptSha256: await sha256HexOfBytes(bytes) }
      } else {
        const previous = await files.read(path)
        const kept = previous ? parseStoredConversation(fromUtf8(previous)) : null
        if (kept?.transcriptSessionId && kept.transcriptSha256) {
          named = { transcriptSessionId: kept.transcriptSessionId, transcriptSha256: kept.transcriptSha256 }
        }
      }
      // Written after the transcript: the chat file only ever names a transcript that is complete on disk.
      await files.write(path, utf8(JSON.stringify({ version: 1, conversation, ...named })))
      await touchIndex(false)
      await applyLimits(conversation.id, false)
    },

    async rename(id: string, title: string): Promise<void> {
      const path = await chatPath(id)
      const bytes = await files.read(path)
      const stored = bytes ? parseStoredConversation(fromUtf8(bytes)) : null
      if (!stored) return
      await files.write(path, utf8(JSON.stringify({ ...stored, conversation: { ...stored.conversation, title } })))
    },

    async remove(id: string): Promise<void> {
      await files.remove(await transcriptPath(id))
      await files.remove(await chatPath(id))
    },

    async clear(): Promise<void> {
      await files.removeTree((await folders).conversations)
    },
  }
}
