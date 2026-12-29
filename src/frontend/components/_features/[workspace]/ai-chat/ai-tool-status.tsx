/** Shown while a turn runs: its place in the queue while it waits for a free agent, else that the agent works. */
export const AIToolStatus = ({ queuePosition = null }: { queuePosition?: number | null }) => (
  <div
    className='flex w-fit items-center gap-2 rounded-full border border-neutral-200 bg-neutral-50 px-3 py-1 text-[11.5px] text-neutral-500 dark:border-white/10 dark:bg-white/[0.04] dark:text-neutral-400'
    role='status'
    aria-live='polite'
  >
    <span
      className='block h-2.5 w-2.5 animate-spin rounded-full border border-current border-t-transparent'
      aria-hidden
    />
    <span>
      {queuePosition === null
        ? 'AI is working…'
        : queuePosition <= 1
          ? 'Waiting for the assistant: you are next in the queue'
          : `Waiting for the assistant: position ${queuePosition} in the queue`}
    </span>
  </div>
)
