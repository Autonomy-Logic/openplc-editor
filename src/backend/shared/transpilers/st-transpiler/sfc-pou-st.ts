import type { PLCProjectData } from '../../../../middleware/shared/ports/types'
import { fromPortShape } from '../transpile-from-port'
import { generateSfcPou } from './emit/pou-sfc'

/**
 * The Structured Text the transpiler emits for SFC POU `name`, its action and transition blocks included, from the
 * same project data a build compiles. Refused when the POU is not SFC or its chart does not plan.
 */
export function emitSfcPouSt(
  projectData: PLCProjectData,
  name: string,
): { ok: true; st: string } | { ok: false; reason: string } {
  const project = fromPortShape(projectData)
  const pou = project.pous.find((candidate) => candidate.name.toUpperCase() === name.toUpperCase())
  if (!pou) return { ok: false, reason: `no POU named ${name}` }
  if (pou.body.language !== 'sfc') return { ok: false, reason: `${pou.name} is not an SFC POU` }
  try {
    return {
      ok: true,
      st: generateSfcPou(pou, project)
        .map(([text]) => text)
        .join(''),
    }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}
