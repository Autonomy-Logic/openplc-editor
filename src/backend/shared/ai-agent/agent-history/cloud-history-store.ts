/** The cloud agent history: Autonomy Edge keeps the conversations of an Edge project and their transcripts. */
import type {
  AgentConversation,
  AgentHistoryCloud,
  AgentHistoryMessage,
  AgentHistoryStore,
} from '../../../../middleware/shared/ports/agent-history'
import {
  agentTranscriptText,
  storedCommands,
  toChatMessageContent,
} from '../../../../middleware/shared/utils/agent-history/visible-chat'

function time(iso: string): number {
  const at = Date.parse(iso)
  return Number.isNaN(at) ? 0 : at
}

export function createCloudAgentHistoryStore(cloud: AgentHistoryCloud, projectId: string): AgentHistoryStore {
  return {
    location: { storage: 'cloud', projectId },

    async list() {
      const conversations = await cloud.list({ projectId, kind: 'agent' })
      return conversations
        .map(({ id, title, updatedAt }) => ({ id, title, updatedAt: time(updatedAt) }))
        .sort((a, b) => b.updatedAt - a.updatedAt)
    },

    async get(id): Promise<AgentConversation | null> {
      let detail: Awaited<ReturnType<AgentHistoryCloud['get']>>
      try {
        detail = await cloud.get(id)
      } catch {
        return null
      }
      const messages = detail.messages.flatMap((stored): AgentHistoryMessage[] => {
        const blocks = toChatMessageContent(stored.content)
        const content = agentTranscriptText(stored.role, blocks)
        if (content === '') return []
        const commands = stored.role === 'assistant' ? storedCommands(blocks) : []
        return [
          {
            id: stored.id,
            role: stored.role,
            content,
            timestamp: time(stored.createdAt),
            ...(commands.length > 0 ? { commands } : {}),
          },
        ]
      })
      const updatedAt = time(detail.updatedAt)
      return {
        id: detail.id,
        title: detail.title,
        createdAt: messages[0]?.timestamp ?? updatedAt,
        updatedAt,
        tier: null,
        messages,
      }
    },

    transcript: () => Promise.resolve(null),

    // Edge stores every turn itself.
    save: () => Promise.resolve(),

    async rename(id, title) {
      await cloud.rename(id, title)
    },

    remove: (id) => cloud.remove(id),

    clear: () => cloud.clear({ projectId, kind: 'agent' }),
  }
}
