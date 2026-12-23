/** Whether the assistant may talk to Autonomy Edge, and how a refused request changes that. */

import { useCallback, useEffect, useState } from 'react'

import type { EdgeAccountPort } from '../../../../../middleware/shared/ports/edge-account-port'
import type { PlatformCapabilities } from '../../../../../middleware/shared/ports/platform-capabilities'
import { useEdgeAccount } from '../../../../hooks/use-edge-account'

/** The status the AI routes answer a missing or refused session with. */
const SIGN_IN_STATUS = 401

export interface AssistantAccess {
  needsSignIn: boolean
  /** The account is known good (or the build has none), so reads that need a session may run. */
  ready: boolean
  reason: 'expired' | 'signed-out'
  /** The signed-in account's id; null when none is known. */
  userId: string | null
  /** Record a refused request. True when it was a sign-in refusal and the gate now shows. */
  noteRefusal: (status: number | undefined) => boolean
  /** `sessionRestored`: the account hook already re-read on the session's restoration. */
  signedIn: (sessionRestored?: boolean) => void
}

export function useAssistantAccess(capabilities: PlatformCapabilities, account?: EdgeAccountPort): AssistantAccess {
  const gated = capabilities.hasEdgeAccount && account !== undefined
  const { status, user, signedOutReason, refresh } = useEdgeAccount(gated, account)
  const [refused, setRefused] = useState(false)
  const quiet = !gated && account !== undefined && capabilities.hasEdgeSessionWithoutAccountUi === true
  const [quietUserId, setQuietUserId] = useState<string | null>(null)

  // No account UI here, but a session may exist: its id keys what the assistant keeps per user.
  useEffect(() => {
    if (!quiet || !account) {
      setQuietUserId(null)
      return
    }

    let current = true
    account.fetchUser().then(
      (read) => {
        if (current) setQuietUserId(read.status === 'signed-in' ? read.user.id : null)
      },
      () => undefined,
    )

    return () => {
      current = false
    }
  }, [quiet, account])

  useEffect(() => {
    if (status === 'signed-in') {
      setRefused(false)
    }
  }, [status])

  const noteRefusal = useCallback(
    (httpStatus: number | undefined): boolean => {
      if (!gated || httpStatus !== SIGN_IN_STATUS) {
        return false
      }

      setRefused(true)
      // The account hook has not seen the refusal — the request was not one it made.
      void refresh()

      return true
    },
    [gated, refresh],
  )

  const signedIn = useCallback(
    (sessionRestored = false) => {
      setRefused(false)

      if (!sessionRestored) {
        void refresh()
      }
    },
    [refresh],
  )

  return {
    needsSignIn: gated && (status === 'signed-out' || refused),
    ready: !gated || status === 'signed-in',
    reason: signedOutReason,
    userId: user?.id ?? quietUserId,
    noteRefusal,
    signedIn,
  }
}
