const PLC_STATUS_CLASSES: Record<string, string> = {
  RUNNING: 'text-green-600 dark:text-green-400',
  STOPPED: 'text-red-600 dark:text-red-400',
  EMPTY: 'text-yellow-600 dark:text-yellow-400',
  INIT: 'text-blue-600 dark:text-blue-400',
  ERROR: 'text-red-600 dark:text-red-400',
}

const UNKNOWN_PLC_STATUS_CLASSES = 'text-neutral-500 dark:text-neutral-400'

/** Text colour classes of a PLC status reported by the runtime. */
export function plcStatusClasses(status: string): string {
  return PLC_STATUS_CLASSES[status] ?? UNKNOWN_PLC_STATUS_CLASSES
}
