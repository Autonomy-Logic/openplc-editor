import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import {
  type AgentHistoryLimits,
  type AgentHistoryStore,
  UNLIMITED_AGENT_HISTORY,
} from '../../../../../middleware/shared/ports/agent-history'
import { getAgentTurnRunner } from '../../../../../middleware/shared/ports/agent-turn-runner'
import {
  useAgentHistory,
  useAgentTransport,
  useAI,
  useCapabilities,
  useEdgeAccountPort,
} from '../../../../../middleware/shared/providers'
import { readAgentHistoryLimits } from '../../../../../middleware/shared/utils/agent-history/limits'
import { APP_VERSION } from '../../../../data/constants/app-version'
import { trackConversationDeleted, trackConversationLoaded } from '../../../../services/ai/telemetry'
import {
  applyAgentEntitlement,
  isEdgeAgentRunner,
  setAgentAccount,
} from '../../../../services/ai-agent/editor-agent-runner'
import { useOpenPLCStore, useOpenPLCStoreApi } from '../../../../store'
import { EdgeSignInModal } from '../../../_organisms/edge-sign-in-modal'
import { AgentChangesList } from './agent-changes-list'
import { AgentControls } from './agent-controls'
import { useAgentSettings } from './agent-settings'
import { AgentUsage } from './agent-usage'
import { AIChatInput } from './ai-chat-input'
import { AIChatTurn } from './ai-chat-message'
import { AIChatSignInNotice } from './ai-chat-sign-in'
import { groupMessagesIntoTurns } from './ai-chat-turns'
import { agentHistoryQueryKey, AIConversationList } from './ai-conversation-list'
import { AISettingsPopover } from './ai-settings-popover'
import { AITierBadge } from './ai-tier-badge'
import { AIToolStatus } from './ai-tool-status'
import { readUsageCredits } from './usage-credits'
import { endAgentAccount, useAgentTurn } from './use-agent-turn'
import { useAssistantAccess } from './use-assistant-access'
import { useStickToBottom } from './use-stick-to-bottom'

const SIGN_IN_TEXT = 'Sign in to Autonomy Edge to use the assistant.'
const UNAVAILABLE_TEXT = 'The assistant is unavailable.'

export const AIChatPanel = () => {
  const store = useOpenPLCStoreApi()
  const aiState = useOpenPLCStore((s) => s.ai)
  const editor = useOpenPLCStore((s) => s.editor)
  const {
    setChatOpen,
    setActiveEditorPou,
    clearConversation,
    setUsage,
    setSubscription,
    setConversationId,
    replaceMessages,
    setLoadingConversation,
  } = useOpenPLCStore((s) => s.aiActions)

  const capabilities = useCapabilities()
  const ai = useAI()
  const agentTransport = useAgentTransport()
  const historyPort = useAgentHistory()
  const edgeAccount = useEdgeAccountPort()
  const {
    needsSignIn,
    ready: accountReady,
    reason: signInReason,
    userId,
    noteRefusal,
    signedIn: onSignedIn,
  } = useAssistantAccess(capabilities, edgeAccount)
  const [signInOpen, setSignInOpen] = useState(false)
  const queryClient = useQueryClient()
  const projectPath = useOpenPLCStore((s) => s.project.meta.path)
  const projectName = useOpenPLCStore((s) => s.project.meta.name)
  const [historyLimits, setHistoryLimits] = useState<AgentHistoryLimits>(UNLIMITED_AGENT_HISTORY)
  // Edge keeps an Edge project's conversations; the editor keeps a local project's, with their transcripts.
  const history = useMemo<AgentHistoryStore | null>(
    () =>
      historyPort && projectPath !== ''
        ? historyPort.open({ userId, projectPath, projectName, limits: historyLimits })
        : null,
    [historyPort, userId, projectPath, projectName, historyLimits],
  )
  const historyKey = JSON.stringify([history?.location ?? null, userId, projectPath, projectName])
  const agentTurn = useAgentTurn()
  const [settings, changeSettings] = useAgentSettings(userId)
  const streamingMessageId = agentTurn.streamingMessageId
  // A runner other than the Edge one (a local development agent) needs no account.
  const usesEdge = !agentTurn.available || isEdgeAgentRunner(getAgentTurnRunner())

  const pouName = editor.type === 'plc-textual' || editor.type === 'plc-graphical' ? editor.meta.name : null
  const language = editor.type === 'plc-textual' ? editor.meta.language : undefined

  useEffect(() => {
    if (pouName && pouName !== aiState.activeEditorPou) {
      setActiveEditorPou(pouName)
    }
  }, [pouName, aiState.activeEditorPou, setActiveEditorPou])

  // Entitlements decide whether the agent is offered; the plan badge reads them too.
  const didHydrateEntitlementsRef = useRef(false)
  // Another account closes the runner of the previous one and its conversation, then reads the new entitlements.
  useEffect(() => {
    if (!setAgentAccount(store, userId)) return
    endAgentAccount(store)
    clearConversation()
    didHydrateEntitlementsRef.current = false
  }, [store, userId, clearConversation])
  useEffect(() => {
    if (!ai || !accountReady) return
    if (didHydrateEntitlementsRef.current) return
    didHydrateEntitlementsRef.current = true
    void (async () => {
      try {
        const [usage, entitlements] = await Promise.all([ai.fetchUsage(), ai.fetchEntitlements()])
        const credits = readUsageCredits(usage)
        if (credits) setUsage(credits.used, credits.monthlyLimit)
        setSubscription(entitlements.source.subscriptionStatus, null, entitlements.source.planSlug)
        setHistoryLimits(readAgentHistoryLimits(entitlements.agentHistory))
        if (agentTransport) {
          applyAgentEntitlement(store, agentTransport, entitlements.aiAgent === true, APP_VERSION, historyPort?.locate)
        }
      } catch {
        // Retried on the next open of the panel.
        didHydrateEntitlementsRef.current = false
      }
    })()
  }, [ai, accountReady, userId, agentTransport, historyPort, store, setUsage, setSubscription])

  // The session opens with the panel, so the balance shows before the first turn.
  const { available, balance, open: openSession } = agentTurn
  useEffect(() => {
    if (available && balance === null) void openSession()
  }, [available, balance, openSession])

  const messages = aiState.messages

  const {
    containerRef: messagesContainerRef,
    contentRef: messagesContentRef,
    pin,
    followTail,
  } = useStickToBottom(!!streamingMessageId || aiState.isAgenticLoopRunning)

  useLayoutEffect(() => {
    pin()
  }, [messages, streamingMessageId, aiState.isAgenticLoopRunning, pin])

  const { resume: resumeConversation, reset: resetConversation } = agentTurn
  /** The last conversation picked from the history; a slower load of an earlier pick is dropped. */
  const pickedRef = useRef<string | null>(null)
  const handleSelectConversation = useCallback(
    (id: string) => {
      if (!history) return
      pickedRef.current = id
      setLoadingConversation(true)
      void history
        .get(id)
        .catch(() => null)
        .then((stored) => {
          if (pickedRef.current !== id) return
          setLoadingConversation(false)
          if (!stored) return
          resumeConversation(id, stored)
          setConversationId(id)
          replaceMessages(
            stored.messages.map((m) => ({
              id: m.id,
              role: m.role,
              content: m.content,
              timestamp: m.timestamp,
              conversationId: id,
            })),
          )
          if (ai) trackConversationLoaded(ai, { conversationId: id })
        })
    },
    [ai, history, resumeConversation, setConversationId, replaceMessages, setLoadingConversation],
  )

  const handleInsertAtCursor = useCallback((code: string) => {
    window.dispatchEvent(new CustomEvent('ai-insert-at-cursor', { detail: code }))
  }, [])

  const { send: sendTurn, conversationId: agentConversationId } = agentTurn
  const handleSend = useCallback(
    async (userMessage: string, files: readonly File[] = []) => {
      if (!available) return
      followTail()
      const outcome = await sendTurn(userMessage, files, { tier: settings.tier, web: settings.web, history })
      if (outcome.errorCode === 'signed_out') noteRefusal(401)
      void queryClient.invalidateQueries({ queryKey: agentHistoryQueryKey(historyKey) })
    },
    [available, sendTurn, settings, history, historyKey, followTail, noteRefusal, queryClient],
  )

  const handleClear = useCallback(() => {
    pickedRef.current = null
    resetConversation()
    clearConversation()
  }, [resetConversation, clearConversation])

  // A conversation removed from the history while it is on screen ends: the next message starts a new one.
  const handleRemoved = useCallback(
    (id: string | null) => {
      if (id !== null && ai) trackConversationDeleted(ai, { conversationId: id })
      const shown = agentConversationId ?? aiState.conversationId
      if (shown !== null && (id === null || id === shown)) handleClear()
    },
    [ai, agentConversationId, aiState.conversationId, handleClear],
  )

  const showSignIn = needsSignIn && usesEdge
  const inputDisabledReason = showSignIn ? SIGN_IN_TEXT : !available ? UNAVAILABLE_TEXT : undefined

  return (
    <div className='flex h-full w-full flex-col overflow-hidden rounded-[10px] border border-neutral-200 bg-white dark:border-neutral-850 dark:bg-neutral-950'>
      <header className='flex h-10 items-center gap-2 border-b border-neutral-100 pl-3 pr-2 dark:border-white/5'>
        <span className='text-[13px] font-semibold tracking-[0.01em] text-neutral-900 dark:text-white'>AI Chat</span>
        <AITierBadge />
        <div className='flex-1' />
        {messages.length > 0 && (
          <button
            type='button'
            onClick={handleClear}
            className='cursor-pointer rounded px-2 py-1 text-[12px] text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-800 dark:text-neutral-400 dark:hover:bg-white/[0.06] dark:hover:text-white'
            title='Start a new conversation'
          >
            New chat
          </button>
        )}
        {history && available && usesEdge && (
          <AIConversationList
            history={history}
            historyKey={historyKey}
            currentConversationId={agentConversationId ?? aiState.conversationId}
            onSelect={handleSelectConversation}
            onNewChat={handleClear}
            onRemoved={handleRemoved}
          />
        )}
        <AISettingsPopover />
        <button
          type='button'
          onClick={() => setChatOpen(false)}
          className='grid h-[26px] w-[26px] cursor-pointer place-items-center rounded text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-800 dark:text-neutral-400 dark:hover:bg-white/[0.06] dark:hover:text-white'
          title='Close chat'
        >
          <svg
            width='15'
            height='15'
            viewBox='0 0 24 24'
            fill='none'
            stroke='currentColor'
            strokeWidth='1.75'
            strokeLinecap='round'
            strokeLinejoin='round'
          >
            <path d='M18 6 6 18M6 6l12 12' />
          </svg>
        </button>
      </header>

      <div className='flex min-h-0 flex-1 flex-col overflow-hidden'>
        {/* `overflow-anchor:none`: browser scroll anchoring fights our own tail pin. */}
        <div
          ref={messagesContainerRef}
          // Focusable so the hook's PageUp/Home/ArrowUp detach actually receives keydown.
          tabIndex={0}
          role='log'
          aria-label='Conversation'
          className='focus-visible:ring-brand/40 min-h-0 flex-1 overflow-y-auto overflow-x-hidden outline-none [overflow-anchor:none] focus-visible:ring-1'
        >
          {messages.length === 0 ? (
            <div className='px-7 pb-7 pt-20 text-center'>
              <div className='mx-auto mb-4 grid h-12 w-12 place-items-center rounded-xl bg-gradient-to-br from-brand to-blue-500 text-white shadow-[0_8px_24px_-8px_rgba(4,100,251,0.6)]'>
                <svg
                  width='22'
                  height='22'
                  viewBox='0 0 24 24'
                  fill='none'
                  stroke='currentColor'
                  strokeWidth='1.75'
                  strokeLinecap='round'
                  strokeLinejoin='round'
                >
                  <path d='M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M5.6 18.4l2.8-2.8M15.6 8.4l2.8-2.8' />
                </svg>
              </div>
              <div className='mb-1.5 text-[17px] font-semibold text-neutral-900 dark:text-white'>
                Ask about your project
              </div>
              <p className='mx-auto max-w-[320px] text-[12.5px] leading-[1.55] text-neutral-500 dark:text-neutral-400'>
                {available || showSignIn
                  ? 'The AI can create POUs, add variables, explain code, and edit your project.'
                  : UNAVAILABLE_TEXT}
              </p>
            </div>
          ) : (
            <div ref={messagesContentRef} className='flex min-w-0 flex-col gap-3 px-3.5 pb-2 pt-4'>
              {groupMessagesIntoTurns(messages, streamingMessageId).map((turn) => (
                <AIChatTurn
                  key={turn.kind === 'user' ? turn.message.id : turn.id}
                  turn={turn}
                  language={language}
                  onInsertAtCursor={handleInsertAtCursor}
                />
              ))}
              {aiState.isAgenticLoopRunning && <AIToolStatus queuePosition={agentTurn.queuePosition} />}
            </div>
          )}
        </div>
        <AgentChangesList />
      </div>

      {/* Where the build opens the sign-in dialog by itself, no second one is offered. */}
      {showSignIn && (
        <AIChatSignInNotice
          reason={signInReason}
          onSignIn={capabilities.requiresEdgeAccount ? undefined : () => setSignInOpen(true)}
        />
      )}

      {available && (
        <AgentControls
          tier={settings.tier}
          web={settings.web}
          disabled={agentTurn.running}
          onTierChange={(tier) => changeSettings({ tier })}
          onWebChange={(web) => changeSettings({ web })}
        />
      )}
      {available && <AgentUsage usage={agentTurn.usage} balance={usesEdge ? agentTurn.balance : null} />}

      <AIChatInput
        onSend={(msg, files) => void handleSend(msg, files)}
        attachments={available}
        onCancel={agentTurn.cancel}
        isLoading={!!streamingMessageId}
        disabled={!available || showSignIn}
        disabledReason={inputDisabledReason}
      />

      {needsSignIn && edgeAccount && !capabilities.requiresEdgeAccount && (
        <EdgeSignInModal
          open={signInOpen}
          onOpenChange={setSignInOpen}
          account={edgeAccount}
          reason={signInReason}
          onSignedIn={({ sessionRestored }) => {
            setSignInOpen(false)
            onSignedIn(sessionRestored)
          }}
        />
      )}
    </div>
  )
}
