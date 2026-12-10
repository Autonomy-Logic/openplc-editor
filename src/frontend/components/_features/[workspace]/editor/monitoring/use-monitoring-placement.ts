import { useCallback } from 'react'

import { useOpenPLCStore } from '../../../../../store'
import type { TabsProps } from '../../../../../store/slices/tabs/types'
import { CreateEditorObjectFromTab } from '../../../../../store/slices/tabs/utils'

export const MONITORING_TAB: TabsProps = {
  name: 'Monitoring',
  path: '/data/monitoring',
  elementType: { type: 'monitoring' },
}

/**
 * The monitor tables show in one place at a time: a tab of their own, or the side panel that stays
 * beside every other tab. The place last chosen is where the project tree opens them again.
 */
export function useMonitoringPlacement() {
  const dockState = useOpenPLCStore(useCallback((s) => s.workspace.monitoringDock, []))
  const setMonitoringDock = useOpenPLCStore(useCallback((s) => s.workspaceActions.setMonitoringDock, []))
  const forceCloseFile = useOpenPLCStore(useCallback((s) => s.sharedWorkspaceActions.forceCloseFile, []))
  const updateTabs = useOpenPLCStore(useCallback((s) => s.tabsActions.updateTabs, []))
  const getEditorFromEditors = useOpenPLCStore(useCallback((s) => s.editorActions.getEditorFromEditors, []))
  const addModel = useOpenPLCStore(useCallback((s) => s.editorActions.addModel, []))
  const setEditor = useOpenPLCStore(useCallback((s) => s.editorActions.setEditor, []))

  const openTab = useCallback(() => {
    updateTabs(MONITORING_TAB)
    const model = getEditorFromEditors(MONITORING_TAB.name) ?? CreateEditorObjectFromTab(MONITORING_TAB)
    addModel(model)
    setEditor(model)
  }, [addModel, getEditorFromEditors, setEditor, updateTabs])

  const dock = useCallback(() => {
    setMonitoringDock({ isPreferred: true, isOpen: true })
    if (getEditorFromEditors(MONITORING_TAB.name)) forceCloseFile(MONITORING_TAB.name)
  }, [forceCloseFile, getEditorFromEditors, setMonitoringDock])

  const openAsTab = useCallback(() => {
    setMonitoringDock({ isPreferred: false, isOpen: false })
    openTab()
  }, [openTab, setMonitoringDock])

  const hide = useCallback(() => setMonitoringDock({ isPreferred: true, isOpen: false }), [setMonitoringDock])

  const open = useCallback(() => {
    if (dockState.isPreferred) dock()
    else openTab()
  }, [dock, dockState.isPreferred, openTab])

  return { isDocked: dockState.isPreferred, isDockOpen: dockState.isOpen, open, dock, openAsTab, hide }
}
