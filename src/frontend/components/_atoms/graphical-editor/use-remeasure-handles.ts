import { useUpdateNodeInternals } from '@xyflow/react'
import { useEffect, useMemo, useRef } from 'react'

type PlacedHandle = { id?: string | null; relPosition?: { x: number; y: number } }

/**
 * Re-measures the handles of node `id` when their ids or positions change after it mounted, so React Flow draws the
 * wires on pins rebuilt under the same node id.
 */
export function useRemeasureHandles(id: string, handles: readonly PlacedHandle[]): void {
  const updateNodeInternals = useUpdateNodeInternals()
  const key = useMemo(
    () => handles.map((handle) => `${handle.id ?? ''}@${handle.relPosition?.x},${handle.relPosition?.y}`).join('|'),
    [handles],
  )
  const measured = useRef(key)
  useEffect(() => {
    if (measured.current === key) return
    measured.current = key
    updateNodeInternals(id)
  }, [key, id, updateNodeInternals])
}
