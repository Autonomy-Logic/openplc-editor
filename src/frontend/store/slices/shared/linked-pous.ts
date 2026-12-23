import type { PLCBody } from '../../../../middleware/shared/ports/types'
import { variableNamePattern } from '../../../../middleware/shared/utils/sfc-layout/model'
import { replaceInStCode } from '../../../../middleware/shared/utils/st-text/scan'
import type { FBDFlowType } from '../fbd'
import type { LadderFlowType } from '../ladder'
import type { SharedRootState } from './types'

/** Another POU an undo snapshot restores with its own: its body and, for LD and FBD, its flow. */
export type LinkedPou = { body: PLCBody; ladderFlow?: LadderFlowType; fbdFlow?: FBDFlowType }

/** The current state of the POUs `names`, by name; names that are not POUs are left out. */
export function linkedPous(
  state: Pick<SharedRootState, 'project' | 'ladderFlows' | 'fbdFlows'>,
  names: Iterable<string>,
): Record<string, LinkedPou> {
  const linked: Record<string, LinkedPou> = {}
  for (const name of names) {
    const pou = state.project.data.pous.find((candidate) => candidate.name === name)
    if (!pou) continue
    linked[name] = {
      body: pou.body,
      ladderFlow: state.ladderFlows.find((flow) => flow.name === name),
      fbdFlow: state.fbdFlows.find((flow) => flow.name === name),
    }
  }
  return linked
}

/**
 * Puts back the POUs an undo snapshot carries besides its own, and marks each one that changed unsaved. Flows go back
 * with their bodies, so a later write-back cannot bring the undone text back.
 */
export function restoreLinkedPous(state: SharedRootState, linked: Record<string, LinkedPou> | undefined): void {
  for (const [name, saved] of Object.entries(linked ?? {})) {
    const pou = state.project.data.pous.find((candidate) => candidate.name === name)
    if (!pou) continue
    const ladderFlow = state.ladderFlows.find((flow) => flow.name === name)
    const fbdFlow = state.fbdFlows.find((flow) => flow.name === name)
    if (pou.body === saved.body && ladderFlow === saved.ladderFlow && fbdFlow === saved.fbdFlow) continue
    state.projectActions.updatePou({ name, content: saved.body })
    if (saved.ladderFlow)
      state.ladderFlowActions.applyLadderFlowSnapshot({ editorName: name, snapshot: saved.ladderFlow })
    if (saved.fbdFlow) state.fbdFlowActions.applyFBDFlowSnapshot({ editorName: name, snapshot: saved.fbdFlow })
    state.sharedWorkspaceActions.handleFileAndWorkspaceSavedState(name)
  }
}

/** `node` with its variable renamed when that variable is `oldName` or a member of it (`oldName.X`). */
function renamedVariableNode<N extends { data: unknown }>(node: N, oldName: string, newName: string): N {
  const data = node.data
  if (typeof data !== 'object' || data === null) return node
  const variable: unknown = Reflect.get(data, 'variable')
  if (typeof variable !== 'object' || variable === null) return node
  const name: unknown = Reflect.get(variable, 'name')
  if (typeof name !== 'string') return node
  const old = oldName.toUpperCase()
  const upper = name.toUpperCase()
  if (upper !== old && !upper.startsWith(`${old}.`)) return node
  return { ...node, data: { ...data, variable: { ...variable, name: newName + name.slice(oldName.length) } } }
}

/**
 * Renames the variable `oldName`, and its members, in the code of the POU `block`: in ST and IL outside strings and
 * comments, on the variable nodes in LD and FBD. Returns true when the POU changed.
 */
export function renameInBlock(state: SharedRootState, block: string, oldName: string, newName: string): boolean {
  const pou = state.project.data.pous.find((candidate) => candidate.name === block)
  if (!pou) return false
  const { language, value } = pou.body
  if ((language === 'st' || language === 'il') && typeof value === 'string') {
    const renamed = replaceInStCode(value, variableNamePattern(oldName), newName)
    if (renamed === value) return false
    state.projectActions.updatePou({ name: block, content: { language, value: renamed } })
    return true
  }
  let changed = false
  if (language === 'ld') {
    for (const rung of state.ladderFlows.find((flow) => flow.name === block)?.rungs ?? []) {
      const nodes = rung.nodes.map((node) => renamedVariableNode(node, oldName, newName))
      if (nodes.every((node, index) => node === rung.nodes[index])) continue
      state.ladderFlowActions.setNodes({ editorName: block, rungId: rung.id, nodes })
      changed = true
    }
  } else if (language === 'fbd') {
    const flow = state.fbdFlows.find((candidate) => candidate.name === block)
    const nodes = flow?.rung.nodes.map((node) => renamedVariableNode(node, oldName, newName)) ?? []
    if (flow && nodes.some((node, index) => node !== flow.rung.nodes[index])) {
      state.fbdFlowActions.setNodes({ editorName: block, nodes })
      changed = true
    }
  }
  return changed
}
