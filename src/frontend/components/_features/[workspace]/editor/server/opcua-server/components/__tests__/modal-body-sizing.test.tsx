import type { VariableTreeNode } from '@root/frontend/utils/opcua/types'
import { describe, expect, it } from '@jest/globals'
import { render, screen } from '@testing-library/react'

import { VariableConfigModal } from '../variable-config-modal'

const variable: VariableTreeNode = {
  id: 'main-TANK_LEVEL',
  name: 'TANK_LEVEL',
  type: 'variable',
  pouName: 'main',
  variablePath: 'TANK_LEVEL',
  isSelectable: true,
  variableType: 'INT',
}

describe('Configure OPC-UA Node, body sizing', () => {
  it('should size the scrolling body from its content, so WebKit does not collapse it', () => {
    render(
      <VariableConfigModal
        isOpen
        onClose={() => undefined}
        onSave={() => undefined}
        variable={variable}
        existingNodeIds={[]}
      />,
    )

    const body = screen.getByText('Node ID').closest('.overflow-y-auto')

    expect(body?.classList.contains('flex-auto')).toBe(true)
    expect(body?.classList.contains('flex-1')).toBe(false)
  })
})
