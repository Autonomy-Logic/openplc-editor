import * as Tabs from '@radix-ui/react-tabs'
import { cn } from '@root/frontend/utils/cn'

type TabItemProps = {
  value: string
  label: string
  isActive: boolean
  testId?: string
}

/** One tab trigger of a PROFINET editor, styled as the EtherCAT editors' tabs. */
const TabItem = ({ value, label, isActive, testId }: TabItemProps) => (
  <Tabs.Trigger
    value={value}
    data-testid={testId}
    className={cn(
      'px-4 py-2 font-caption !text-xs font-medium transition-colors',
      'border-b-2 border-transparent',
      'hover:text-brand-medium dark:hover:text-brand-light',
      isActive
        ? 'border-brand-medium text-brand-medium dark:border-brand-light dark:text-brand-light'
        : 'text-neutral-500 dark:text-neutral-400',
    )}
  >
    {label}
  </Tabs.Trigger>
)

export { TabItem }
