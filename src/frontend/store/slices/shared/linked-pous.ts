import type { PLCBody } from '../../../../middleware/shared/ports/types'
import { variableNamePattern } from '../../../../middleware/shared/utils/sfc-layout/model'
import { replaceInStCode } from '../../../../middleware/shared/utils/st-text/scan'
import type { FBDFlowType } from '../fbd'
import type { LadderFlowType } from '../ladder'
import type { SharedRootState } from './types'

/** A POU's code: its body and, for LD and FBD, its flow. */
export type LinkedCode = { body: PLCBody; ladderFlow?: LadderFlowType; fbdFlow?: FBDFlowType }

/**
 * Another POU an undo snapshot restores with its own. `expected` is its code right after the edit the snapshot
 * reverses; when the code differs from it, the POU was edited since and only the snapshot's rename is reverted.
 */
export type LinkedPou = LinkedCode & { expected?: LinkedCode }

/** A rename that turns the linked POUs back into the snapshot's code: `from` becomes `to`. */
export type LinkedRevert = { from: string; to: string }

type CodeState = Pick<SharedRootState, 'project' | 'ladderFlows' | 'fbdFlows'>

function currentCode(state: CodeState, name: string): LinkedCode | undefined {
  const pou = state.project.data.pous.find((candidate) => candidate.name === name)
  if (!pou) return undefined
  return {
    body: pou.body,
    ladderFlow: state.ladderFlows.find((flow) => flow.name === name),
    fbdFlow: state.fbdFlows.find((flow) => flow.name === name),
  }
}

/** The current code of the POUs `names`, by name; names that are not POUs are left out. */
export function linkedPous(state: CodeState, names: Iterable<string>): Record<string, LinkedPou> {
  const linked: Record<string, LinkedPou> = {}
  for (const name of names) {
    const code = currentCode(state, name)
    if (code) linked[name] = code
  }
  return linked
}

/** `linked` with each POU's current code as its `expected` code. */
export function withExpectedCode(state: CodeState, linked: Record<string, LinkedPou>): Record<string, LinkedPou> {
  const marked: Record<string, LinkedPou> = {}
  for (const [name, saved] of Object.entries(linked)) marked[name] = { ...saved, expected: currentCode(state, name) }
  return marked
}

/** True when the code a user edits (text, rungs, FBD network) is the same object in `a` and `b`. */
function sameCode(a: LinkedCode, b: LinkedCode): boolean {
  if (a.body.language === 'ld') return a.ladderFlow?.rungs === b.ladderFlow?.rungs
  if (a.body.language === 'fbd') return a.fbdFlow?.rung === b.fbdFlow?.rung
  return a.body.value === b.body.value
}

/**
 * Puts back the POUs an undo snapshot carries besides its own, and marks each one that changed unsaved. Flows go back
 * with their bodies, so a later write-back cannot bring the undone text back. A POU of another language is left alone;
 * one edited since the snapshot's edit only gets `revert`, so the later edit is kept. Returns the POUs it changed.
 */
export function restoreLinkedPous(
  state: SharedRootState,
  linked: Record<string, LinkedPou> | undefined,
  revert?: LinkedRevert,
): string[] {
  const changed: string[] = []
  for (const [name, saved] of Object.entries(linked ?? {})) {
    const current = currentCode(state, name)
    if (!current || current.body.language !== saved.body.language) continue
    if (saved.expected && revert && !sameCode(saved.expected, current)) {
      if (renameInBlock(state, name, revert.from, revert.to)) {
        state.sharedWorkspaceActions.handleFileAndWorkspaceSavedState(name)
        changed.push(name)
      }
      continue
    }
    const { body, ladderFlow, fbdFlow } = current
    if (body === saved.body && ladderFlow === saved.ladderFlow && fbdFlow === saved.fbdFlow) continue
    state.projectActions.updatePou({ name, content: saved.body })
    if (saved.ladderFlow)
      state.ladderFlowActions.applyLadderFlowSnapshot({ editorName: name, snapshot: saved.ladderFlow })
    if (saved.fbdFlow) state.fbdFlowActions.applyFBDFlowSnapshot({ editorName: name, snapshot: saved.fbdFlow })
    state.sharedWorkspaceActions.handleFileAndWorkspaceSavedState(name)
    changed.push(name)
  }
  return changed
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
