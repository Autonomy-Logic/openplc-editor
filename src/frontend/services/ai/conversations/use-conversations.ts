import { useQuery } from '@tanstack/react-query'

import type { AIConversationSummary } from '../../../../middleware/shared/ports/ai-port'
import { useAI } from '../../../../middleware/shared/providers'

export type { AIConversationSummary as ConversationSummary }

/** The agent conversations of the project, or of the account where the project is not an Edge one. */
export function useConversations(projectId: string | null | undefined) {
  const conversations = useAI()?.conversations

  return useQuery({
    queryKey: ['ai-conversations', projectId],
    queryFn: (): Promise<AIConversationSummary[]> => {
      if (!conversations) return Promise.resolve([])
      return conversations.list(projectId ? { projectId, kind: 'agent' } : { kind: 'agent' })
    },
    enabled: !!conversations,
  })
}
