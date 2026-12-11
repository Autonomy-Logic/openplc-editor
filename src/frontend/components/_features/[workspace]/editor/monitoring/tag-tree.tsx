import { useCallback, useMemo, useState } from 'react'

import type { DebugTreeNode } from '../../../../../../middleware/shared/ports/types'
import { ArrowIcon } from '../../../../../assets/icons/interface/Arrow'
import { cn } from '../../../../../utils/cn'
import { buildMonitorScopes, filterMonitorScopes, type MonitorScope } from '../../../../../utils/monitor-rows'
import { MONITOR_TAG_MIME } from './drag-payload'

type TagTreeProps = {
  tree: ReadonlyMap<string, DebugTreeNode>
  onSendTag: (compositeKey: string) => void
  className?: string
}

type TagNodeProps = {
  node: DebugTreeNode
  level: number
  expanded: Set<string>
  onToggle: (compositeKey: string) => void
  onSendTag: (compositeKey: string) => void
}

const TagNode = ({ node, level, expanded, onToggle, onSendTag }: TagNodeProps) => {
  const hasChildren = (node.children?.length ?? 0) > 0
  const isOpen = expanded.has(node.compositeKey)

  return (
    <li>
      <div
        draggable
        tabIndex={0}
        aria-label={`Tag ${node.name}`}
        title='Drag to a table, or press Enter to add'
        className='flex cursor-grab items-center gap-1 py-[2px] pr-2 outline-none hover:bg-neutral-100 focus-visible:bg-neutral-100 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-brand dark:hover:bg-neutral-900 dark:focus-visible:bg-neutral-900'
        style={{ paddingLeft: `${8 + level * 12}px` }}
        onDragStart={(event) => {
          event.dataTransfer.setData(MONITOR_TAG_MIME, node.compositeKey)
          event.dataTransfer.effectAllowed = 'copy'
        }}
        onDoubleClick={() => onSendTag(node.compositeKey)}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          onSendTag(node.compositeKey)
        }}
      >
        {hasChildren ? (
          <button
            type='button'
            aria-label={`Expand ${node.name} in the tree`}
            aria-expanded={isOpen}
            className='flex h-4 w-4 shrink-0 items-center justify-center'
            onClick={() => onToggle(node.compositeKey)}
          >
            <ArrowIcon
              direction='right'
              className={cn('h-4 w-4 stroke-brand-light transition-all', isOpen && 'rotate-270 stroke-brand')}
            />
          </button>
        ) : (
          <span className='h-4 w-4 shrink-0' />
        )}
        <span className='truncate text-cp-sm text-neutral-1000 dark:text-neutral-50'>{node.name}</span>
        <span className='ml-auto shrink-0 pl-2 text-[10px] uppercase text-neutral-400 dark:text-neutral-600'>
          {node.type}
        </span>
      </div>
      {hasChildren && isOpen && (
        <ul>
          {(node.children ?? []).map((child) => (
            <TagNode
              key={child.compositeKey}
              node={child}
              level={level + 1}
              expanded={expanded}
              onToggle={onToggle}
              onSendTag={onSendTag}
            />
          ))}
        </ul>
      )}
    </li>
  )
}

const TagTree = ({ tree, onSendTag, className }: TagTreeProps) => {
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [collapsedScopes, setCollapsedScopes] = useState<Set<string>>(new Set())

  const scopes: MonitorScope[] = useMemo(() => filterMonitorScopes(buildMonitorScopes(tree), query), [tree, query])

  const onToggle = useCallback((compositeKey: string) => {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(compositeKey)) next.delete(compositeKey)
      else next.add(compositeKey)
      return next
    })
  }, [])

  const toggleScope = useCallback((scope: string) => {
    setCollapsedScopes((previous) => {
      const next = new Set(previous)
      if (next.has(scope)) next.delete(scope)
      else next.add(scope)
      return next
    })
  }, [])

  return (
    <div
      className={cn(
        'flex flex-col overflow-hidden rounded-lg border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-950',
        className,
      )}
    >
      <div className='border-b border-neutral-200 p-2 dark:border-neutral-800'>
        <input
          aria-label='Filter tags'
          placeholder='Filter tags'
          className='h-7 w-full rounded-md border border-neutral-200 bg-transparent px-2 text-cp-sm text-neutral-1000 outline-none focus:border-brand dark:border-neutral-800 dark:text-neutral-50'
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <div className='min-h-0 flex-1 overflow-auto py-1'>
        {scopes.map((scope) => {
          const isOpen = !collapsedScopes.has(scope.scope)
          return (
            <div key={scope.scope}>
              <button
                type='button'
                aria-label={`Scope ${scope.scope}`}
                aria-expanded={isOpen}
                className='flex w-full items-center gap-1 px-2 py-1 text-left hover:bg-neutral-100 dark:hover:bg-neutral-900'
                onClick={() => toggleScope(scope.scope)}
              >
                <ArrowIcon
                  direction='right'
                  className={cn(
                    'h-4 w-4 shrink-0 stroke-brand-light transition-all',
                    isOpen && 'rotate-270 stroke-brand',
                  )}
                />
                <span className='truncate text-cp-sm font-medium text-neutral-1000 dark:text-neutral-50'>
                  {scope.scope}
                </span>
              </button>
              {isOpen && (
                <ul>
                  {scope.nodes.map((node) => (
                    <TagNode
                      key={node.compositeKey}
                      node={node}
                      level={1}
                      expanded={expanded}
                      onToggle={onToggle}
                      onSendTag={onSendTag}
                    />
                  ))}
                </ul>
              )}
            </div>
          )
        })}
        {scopes.length === 0 && (
          <p className={cn('p-3 text-center text-cp-sm text-neutral-400 dark:text-neutral-600')}>
            No tag matches the filter.
          </p>
        )}
      </div>
    </div>
  )
}

export { TagTree }
