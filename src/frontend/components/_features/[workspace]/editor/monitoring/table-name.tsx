import type { TableRename } from './use-table-rename'

type TableNameProps = {
  name: string
  rename: TableRename
}

const TableName = ({ name, rename }: TableNameProps) =>
  rename.isRenaming ? (
    <input
      autoFocus
      aria-label={`Rename ${name}`}
      className='h-5 min-w-0 flex-1 rounded border border-neutral-300 bg-white px-1 text-cp-sm text-neutral-1000 outline-none dark:border-neutral-600 dark:bg-neutral-900 dark:text-neutral-50'
      value={rename.draft}
      onChange={(event) => rename.setDraft(event.target.value)}
      onBlur={rename.commit}
      onMouseDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === 'Enter') rename.commit()
        if (event.key === 'Escape') rename.cancel()
      }}
    />
  ) : (
    <span className='min-w-0 flex-1 truncate text-cp-sm font-medium text-neutral-1000 dark:text-neutral-50'>
      {name}
    </span>
  )

export { TableName }
