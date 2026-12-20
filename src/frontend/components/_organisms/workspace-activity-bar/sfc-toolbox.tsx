import type { DragEvent } from 'react'

import type { SfcTool } from '../../../../middleware/shared/utils/sfc-layout/model'
import SfcElementIcon from '../../../assets/icons/project/sfc-elements'
import { SFC_PLACEMENT_ELEMENTS, sfcDragType } from '../../../utils/graphical/placement-elements'
import { ActivityBarButton } from '../../_atoms/buttons/activity-bar'
import { DragSource } from '../../_molecules/drag-source'
import { TooltipSidebarWrapperButton } from '../../_molecules/workspace-activity-bar/tooltip-button'

const LABELS: Record<SfcTool, string> = {
  step: 'Step',
  transition: 'Transition',
  action: 'Action',
  alternative: 'Alternative Branch',
  parallel: 'Parallel Branch',
  jump: 'Jump',
}

export const SFCToolbox = () => {
  const handleDragStart = (event: DragEvent<HTMLDivElement>, tool: SfcTool) => {
    // The element is part of the type: a drag-over handler can read types but not data.
    event.dataTransfer.setData(sfcDragType(tool), tool)
    event.dataTransfer.setData('text/plain', tool)
    event.dataTransfer.effectAllowed = 'move'
  }

  return (
    <>
      {SFC_PLACEMENT_ELEMENTS.map(({ id }) => (
        <TooltipSidebarWrapperButton key={id} tooltipContent={LABELS[id]}>
          <ActivityBarButton aria-label={LABELS[id]}>
            <DragSource onDragStart={(event) => handleDragStart(event, id)}>
              <SfcElementIcon tool={id} size='md' />
            </DragSource>
          </ActivityBarButton>
        </TooltipSidebarWrapperButton>
      ))}
    </>
  )
}
