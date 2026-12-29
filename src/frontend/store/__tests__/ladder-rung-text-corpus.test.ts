import {
  CORPUS_PROJECTS,
  loadCorpusProject,
} from '@root/backend/shared/transpilers/st-transpiler/__tests__/ld-relayout-corpus/corpus'
import { emitLdBody } from '@root/backend/shared/transpilers/st-transpiler/walker/ld'
import type { RFRung } from '@root/backend/shared/transpilers/st-transpiler/walker/types'
import type { RungLadderState } from '@root/frontend/store/slices'
import { buildWrittenRung, rungToText, type RungTextContext } from '@root/frontend/store/slices/ladder/utils/rung-text'
import { createTestStore } from '@root/frontend/store/testing'
import { parseRungs, printRung } from '@root/frontend/utils/ladder-text/syntax'
import { createBlockSignatureResolver } from '@root/frontend/utils/PLC/xml-parser/block-signatures'
import { pouLabelSource } from '@root/middleware/shared/utils/ladder-layout/labels'

const systemLibraries = createTestStore().getState().libraries.system

const toRf = (rung: RungLadderState): RFRung => ({
  id: rung.id,
  comment: rung.comment,
  reactFlowViewport: rung.reactFlowViewport,
  nodes: rung.nodes.map((node) => ({ id: node.id, type: node.type ?? '', position: node.position, data: node.data })),
  edges: rung.edges.map((edge) => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    sourceHandle: edge.sourceHandle,
    targetHandle: edge.targetHandle,
  })),
})
/** The rung's ST with its temporaries numbered in order: their names come from random node ids. */
const st = (rung: RungLadderState): string => {
  const names = new Map<string, string>()
  return emitLdBody({ rungs: [toRf(rung)] }).bodySt.replace(/_TMP_([A-Za-z_]+?)\d{3,}/g, (name, kind: string) => {
    const known = names.get(name) ?? `_TMP_${kind}#${names.size + 1}`
    names.set(name, known)
    return known
  })
}

/** The rungs each corpus project is expected to show read-only, as `<pou>#<rung number>`; a project not listed has none. */
const READONLY_RUNGS: Record<string, readonly string[]> = {}

/** Rungs that hold text the grammar carries between back-ticks, as `<pou>#<rung number>`, with that text. */
const RAW_OPERANDS: Record<string, Record<string, string>> = {
  'ld-corpus-imported': { 'main_ld#3': 'R := `NOT(man_mode)`' },
}

describe('Ladder text form over the corpus', () => {
  for (const projectName of CORPUS_PROJECTS) {
    const project = loadCorpusProject(projectName)
    const resolveBlock = createBlockSignatureResolver(project.pous, systemLibraries, undefined)
    const expectedReadonly = READONLY_RUNGS[projectName] ?? []
    const readonly: string[] = []
    for (const pou of project.pous.filter((p) => p.body.language === 'ld')) {
      const body: unknown = pou.body.value
      const rungs: RungLadderState[] =
        typeof body === 'object' && body !== null && 'rungs' in body && Array.isArray(body.rungs) ? body.rungs : []
      const context: RungTextContext = {
        variables: [...(pou.interface?.variables ?? []), ...project.configurations.resource.globalVariables],
        resolveBlock,
        labelSource: pouLabelSource(project, pou.name),
      }
      rungs.forEach((rung, index) => {
        const key = `${pou.name}#${index + 1}`
        if (rungToText(rung, context, () => '').kind === 'readonly') readonly.push(key)
        it(`${projectName}/${pou.name} rung ${index + 1} (${rung.comment.split('\n')[0]})`, () => {
          const text = rungToText(rung, context, () => st(rung))
          const printed = printRung(text)
          const [reparsed] = parseRungs(printed)
          expect(printRung(reparsed)).toBe(printed)
          const raw = RAW_OPERANDS[projectName]?.[key]
          if (raw === undefined) expect(printed).not.toContain('`')
          else expect(printed).toContain(raw)
          expect(`${key} ${text.kind}`).toBe(`${key} ${expectedReadonly.includes(key) ? 'readonly' : 'rung'}`)
          if (reparsed.kind !== 'rung') return
          const rebuilt = buildWrittenRung(reparsed, context)
          if (!rebuilt.ok) throw rebuilt.error
          expect(st(rebuilt.rung)).toBe(st(rung))
        })
      })
    }
    it(`${projectName} has ${expectedReadonly.length} read-only rungs`, () => {
      expect(readonly).toEqual(expectedReadonly)
    })
  }
})
