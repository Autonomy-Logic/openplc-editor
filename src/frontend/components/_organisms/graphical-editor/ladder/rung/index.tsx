/**
 * Explain - This is a workaround to avoid the following error:
 * The ```@dnd-kit``` package is not correctly asserted by the lint tool.
 */
import { useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import {
  commentFirstLine,
  LADDER_STYLE,
  LADDER_TYPOGRAPHY,
  rungSummary,
} from '@root/middleware/shared/utils/ladder-layout'
import { memo, type MouseEvent, useCallback, useState } from 'react'

import { StickArrowIcon } from '../../../../../assets/icons/interface/StickArrow'
import { useIsEditingLocked } from '../../../../../hooks/use-editing-lock'
import { rungReviewRef } from '../../../../../services/pou-diff/pou-diff'
import { useOpenPLCStore } from '../../../../../store'
import type { RungLadderState } from '../../../../../store/slices/ladder'
import { cn } from '../../../../../utils/cn'
import { ACCEPT_BUTTON, REJECT_BUTTON } from '../../../../_features/[workspace]/editor/agent-review/pou-review'
import { useBoundPou } from '../../../../_features/[workspace]/editor/graphical/active-context'
import { usePouDiff } from '../../../../_features/[workspace]/editor/pou-diff/context'
import { RungBody } from '../../../../_molecules/graphical-editor/ladder/rung/body'
import { RungCommentLine } from '../../../../_molecules/graphical-editor/ladder/rung/comment-line'
import { RungGutter } from '../../../../_molecules/graphical-editor/ladder/rung/gutter'
import { useLadderPouCanvas } from '../../../../_molecules/graphical-editor/ladder/rung/pou-canvas'
import { type RungAction, RungActions } from '../../../../_molecules/graphical-editor/ladder/rung/rung-actions'
import { RungMenu, type RungMenuItem } from '../../../../_molecules/graphical-editor/ladder/rung/rung-menu'

/** Height of a collapsed rung's single line, in px. */
const COLLAPSED_HEIGHT = 28
/** How a rung under a diff is tinted and named, by its mark. */
const REVIEW_MARK = {
  added: { tint: 'bg-green-500/10 ring-1 ring-inset ring-green-500/40', label: 'New rung' },
  modified: { tint: 'bg-green-500/10 ring-1 ring-inset ring-green-500/40', label: 'Changed rung' },
  before: { tint: 'bg-red-500/10 ring-1 ring-inset ring-red-500/40 opacity-80', label: 'Before' },
  removed: { tint: 'bg-red-500/10 ring-1 ring-inset ring-red-500/40 opacity-80', label: 'Removed rung' },
} as const

/** Top padding of the rung body above its canvas, in px. */
const BODY_TOP = 4

const IS_MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform)
/** The shortcut label of `key` with the platform's command modifier. */
export const modShortcut = (key: string): string => (IS_MAC ? `⌘${key}` : `Ctrl + ${key}`)
export const DELETE_SHORTCUT = IS_MAC ? '⌘⌫' : 'Ctrl + Del'

/** Whether rung `rungId` is open in the active LD editor; rungs are open until collapsed. */
export function useIsRungOpen(rungId: string): boolean {
  return useOpenPLCStore((state) =>
    state.editor.type === 'plc-graphical' && state.editor.graphical.language === 'ld'
      ? (state.editor.graphical.openedRungs.find((entry) => entry.rungId === rungId)?.open ?? true)
      : true,
  )
}

type RungProps = {
  className?: string
  index: number
  id: string
  rung: RungLadderState
  nodeDivergences?: string[]
  isDebuggerActive?: boolean
  selected?: boolean
  onSelect?: (rungId: string, options?: { extend?: boolean; toggle?: boolean }) => void
  editingComment?: boolean
  onEditingCommentChange?: (rungId: string, editing: boolean) => void
}

const Rung = ({
  className,
  index,
  id,
  rung,
  nodeDivergences,
  isDebuggerActive,
  selected = false,
  onSelect,
  editingComment = false,
  onEditingCommentChange,
}: RungProps) => {
  const editorName = useBoundPou()
  const isEditingLocked = useIsEditingLocked()
  const { addComment, duplicateRung } = useOpenPLCStore((state) => state.ladderFlowActions)
  const openModal = useOpenPLCStore((state) => state.modalActions.openModal)
  const updateModelLadder = useOpenPLCStore((state) => state.editorActions.updateModelLadder)
  const isOpen = useIsRungOpen(rung.id)
  const pouDiff = usePouDiff()
  const agentReview = pouDiff?.review
  const reviewed = pouDiff?.diff.rungs.get(rung.id)
  const reviewMark = reviewed ? REVIEW_MARK[reviewed.mark] : undefined
  // A removed rung has no number of its own in the diagram, so its id names it.
  const reviewedName =
    reviewed && reviewMark
      ? `${reviewMark.label.toLowerCase()} ${reviewed.mark === 'removed' || index < 0 ? reviewed.rungId : index + 1}`
      : ''
  const canvas = useLadderPouCanvas()
  const mainWireY = canvas?.layouts.get(rung)?.mainWireY ?? LADDER_STYLE.padT

  const { attributes, listeners, setNodeRef, transform, transition } = useSortable({ id })
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null)

  const comment = rung.comment ?? ''
  const wireTop = isOpen ? LADDER_STYLE.commentH + BODY_TOP + mainWireY : COLLAPSED_HEIGHT / 2
  const railX = LADDER_STYLE.gutter + (canvas?.presentation.railX ?? 0)

  const toggleOpen = () => updateModelLadder({ openRung: { rungId: rung.id, open: !isOpen } })
  const setEditing = (editing: boolean) => onEditingCommentChange?.(rung.id, editing && !isEditingLocked)
  const closeMenu = useCallback(() => setMenuAt(null), [])

  const menuItems: RungMenuItem[] = [
    {
      label: 'Duplicate rung',
      shortcut: modShortcut('D'),
      disabled: isEditingLocked,
      onSelect: () => duplicateRung({ editorName, rungId: rung.id }),
    },
    { label: 'Edit comment', shortcut: modShortcut('/'), disabled: isEditingLocked, onSelect: () => setEditing(true) },
    { label: isOpen ? 'Collapse rung' : 'Expand rung', shortcut: modShortcut('.'), onSelect: toggleOpen },
    null,
    {
      label: 'Delete rung',
      shortcut: DELETE_SHORTCUT,
      disabled: isEditingLocked,
      danger: true,
      onSelect: () => openModal('confirm-delete-element', rung),
    },
  ]

  const actions: RungAction[] = [
    { label: 'Edit comment', icon: 'comment', disabled: isEditingLocked, onClick: () => setEditing(true) },
    {
      label: 'Duplicate rung',
      icon: 'duplicate',
      disabled: isEditingLocked,
      onClick: () => duplicateRung({ editorName, rungId: rung.id }),
    },
    { label: isOpen ? 'Collapse rung' : 'Expand rung', icon: isOpen ? 'collapse' : 'expand', onClick: toggleOpen },
    {
      label: 'Delete rung',
      icon: 'delete',
      danger: true,
      disabled: isEditingLocked,
      onClick: () => openModal('confirm-delete-element', rung),
    },
  ]

  /** Opens the rung menu at the pointer in place of the canvas's radial menu. */
  const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    onSelect?.(rung.id, { toggle: false })
    setMenuAt({ x: event.clientX, y: event.clientY })
  }

  return (
    <div
      aria-label='Rung container'
      className={cn(
        'group relative w-full',
        !isOpen && 'border-y border-neutral-200 dark:border-neutral-800',
        reviewMark?.tint,
        className,
      )}
      id={id}
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      {...Object.entries(attributes).reduce((acc, [key, value]: [string, string]) => {
        if (key === 'tabIndex') return acc
        return { ...acc, [key]: value }
      }, {})}
    >
      {isOpen ? (
        <>
          <RungCommentLine
            comment={comment}
            editing={editingComment}
            onEditingChange={setEditing}
            onCommit={(value) => addComment({ editorName, rungId: rung.id, comment: value })}
          />
          <RungBody rung={rung} nodeDivergences={nodeDivergences} isDebuggerActive={isDebuggerActive} />
        </>
      ) : (
        <div
          aria-label='Collapsed rung'
          className='flex items-center gap-2 text-neutral-500 dark:text-neutral-400'
          style={{
            height: COLLAPSED_HEIGHT,
            paddingLeft: LADDER_STYLE.gutter + 6,
            fontFamily: LADDER_TYPOGRAPHY.family,
            fontSize: LADDER_TYPOGRAPHY.commentSizePx,
          }}
        >
          <button
            aria-label='Expand rung'
            onClick={toggleOpen}
            className='cursor-pointer rounded p-0.5 hover:bg-neutral-100'
          >
            <StickArrowIcon direction='right' className='stroke-neutral-500' />
          </button>
          <span className='truncate'>{comment === '' ? '(no comment)' : commentFirstLine(comment)}</span>
          <span className='shrink-0'>· {rungSummary(rung.nodes) || 'empty'}</span>
        </div>
      )}
      <RungGutter
        label={index >= 0 ? String(index + 1) : ''}
        selected={selected}
        wireTop={wireTop}
        dragListeners={isDebuggerActive || isEditingLocked ? undefined : listeners}
        onSelect={(event) => onSelect?.(rung.id, { extend: event.shiftKey })}
        onContextMenu={handleContextMenu}
      />
      {pouDiff && reviewed && reviewMark && (
        <div
          role='group'
          aria-label={`${reviewMark.label} ${reviewed.rungId}`}
          className='absolute right-3 top-1 z-20 flex items-center gap-1.5'
        >
          <span className='rounded bg-white/80 px-1.5 py-0.5 text-[11px] font-medium text-neutral-700 dark:bg-neutral-900/80 dark:text-neutral-300'>
            {reviewMark.label}
          </span>
          {agentReview && !agentReview.preview && reviewed.mark !== 'before' && (
            <>
              <button
                type='button'
                aria-label={`Accept ${reviewedName}`}
                className={ACCEPT_BUTTON}
                disabled={agentReview.busy}
                onClick={() =>
                  agentReview.run((session) => session.acceptRung(pouDiff.diff.path, rungReviewRef(reviewed, 'accept')))
                }
              >
                Accept
              </button>
              <button
                type='button'
                aria-label={`Reject ${reviewedName}`}
                className={REJECT_BUTTON}
                disabled={agentReview.busy}
                onClick={() =>
                  agentReview.run((session) => session.rejectRung(pouDiff.diff.path, rungReviewRef(reviewed, 'reject')))
                }
              >
                Reject
              </button>
            </>
          )}
        </div>
      )}
      {index >= 0 && !editingComment && !pouDiff && (
        <RungActions
          actions={actions}
          pinned={menuAt !== null}
          right={railX - 6}
          top={isOpen ? 1 : (COLLAPSED_HEIGHT - 20) / 2}
        />
      )}
      {menuAt && <RungMenu at={menuAt} items={menuItems} onClose={closeMenu} />}
    </div>
  )
}

const exportRung = memo(Rung)

export { exportRung as Rung }
