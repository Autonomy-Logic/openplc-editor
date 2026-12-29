import type { AIEntitlements, AIFeatureConfig, AIUsage, BillingErrorPayload } from './types'

/** Language identifiers supported by AI completion. */
export type AICompletionLanguage = 'st' | 'il' | 'python' | 'cpp'

/** Inline completion request parameters. */
export interface AICompleteParams {
  prefix: string
  suffix: string
  language: AICompletionLanguage
  projectContext?: string
  model?: 'haiku' | 'sonnet'
  maxTokens?: number
}

/**
 * Credit status returned by `fetchCredits`.
 * @deprecated Use `fetchEntitlements` + `fetchUsage` instead.
 */
export interface AICreditStatus {
  credits_used: number
  credits_total: number
  tier: 'free' | 'pro'
  current_period_end: string | null
}

/** The wire frames of the completion stream. */
export type AISSEEvent =
  | { type: 'content_block_delta'; delta: string }
  | { type: 'message_stop'; stopReason?: string }
  | { type: 'error'; error: string }

/** Telemetry event names. */
export type AITelemetryEventName =
  | 'completion_requested'
  | 'completion_shown'
  | 'completion_accepted'
  | 'completion_dismissed'
  | 'completion_error'
  | 'completion_timeout'
  | 'completion_empty'
  | 'chat_message'
  | 'chat_rating'
  | 'conversation_created'
  | 'conversation_loaded'
  | 'conversation_renamed'
  | 'conversation_deleted'
  /** Fired when `AcuExhaustionModal` opens. Data: `{ source: 'usage_limit'|'subscription', planSlug, remaining }`. */
  | 'acu_exhausted'
  | 'upgrade_cta_clicked'

/** Thrown as one class by both platforms, so shared code can use `instanceof`. */
export class AIRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter?: number,
    readonly billing?: BillingErrorPayload,
  ) {
    super(message)
    this.name = 'AIRequestError'
  }
}

/** `assistant`: the retired chat assistant; `agent`: the shell agent. */
export type AIConversationKind = 'assistant' | 'agent'

export interface AIConversationSummary {
  id: string
  title: string
  updatedAt: string
  projectId?: string | null
  kind?: AIConversationKind
}

export interface AIConversationDetail extends AIConversationSummary {
  messages: Array<{
    id: string
    role: 'user' | 'assistant'
    /** Opaque on purpose — narrow at the point of use rather than duplicating the wire shape. */
    content: unknown
    /** ISO 8601; the transcript is ordered by this. */
    createdAt: string
    rating?: 'up' | 'down' | null
  }>
}

export interface AIConversationListOptions {
  projectId?: string
  kind?: AIConversationKind
  limit?: number
  offset?: number
}

export interface AIPort extends AIFeatureConfig {
  streamCompletion(params: AICompleteParams, signal?: AbortSignal): AsyncGenerator<string, void, unknown>

  fetchEntitlements(signal?: AbortSignal): Promise<AIEntitlements>

  fetchUsage(signal?: AbortSignal): Promise<AIUsage>

  /**
   * Fetch current AI credit status.
   * @deprecated Use `fetchEntitlements` + `fetchUsage` instead.
   */
  fetchCredits(signal?: AbortSignal): Promise<AICreditStatus>

  /** Fire-and-forget: failures are never surfaced to the caller. */
  sendTelemetry(event: AITelemetryEventName, data: Record<string, unknown>): void

  /** Once per session, fire-and-forget; optional for a platform with no warm endpoint. */
  warmCache?(): void

  /** A build with no conversation store still chats, but hides the history list. */
  conversations?: {
    /** The user's conversations of `kind` in the project `projectId`. */
    list(options?: AIConversationListOptions): Promise<AIConversationSummary[]>
    get(id: string): Promise<AIConversationDetail>
    create(input: { projectId?: string; title?: string }): Promise<AIConversationDetail>
    rename(id: string, title: string): Promise<{ id: string; title: string }>
    remove(id: string): Promise<void>
    /** Removes every conversation of `kind` the user has in the project. */
    clear(options: { projectId: string; kind: AIConversationKind }): Promise<void>
  }
}
