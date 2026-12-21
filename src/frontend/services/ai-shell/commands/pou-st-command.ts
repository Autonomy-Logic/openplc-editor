import type { OpenPLCStore } from '../../../store'
import { fbdBodySt, fbdRungOf } from '../fbd-file'
import { ladderRungsOf, ladderRungSt } from '../ladder-file'
import type { CommandOutput } from './test-command'

export const POU_ST_HELP = [
  'openplc pou st <name> (the Structured Text the compiler generates from a Ladder or FBD body, pending changes included)',
]

const failure = (message: string, exitCode = 1): CommandOutput => ({
  stdout: '',
  stderr: `openplc pou st: ${message}\n`,
  exitCode,
})

/** Runs `openplc pou st <name>`: the body of a graphical POU as the compiler emits it, one section per Ladder rung. */
export function runPouStCommand(store: OpenPLCStore, args: string[]): CommandOutput {
  const [name, ...extra] = args
  if (name === undefined || extra.length > 0) return failure(`usage: ${POU_ST_HELP[0]}`, 2)
  const pous = store.getState().project.data.pous
  const pou = pous.find((each) => each.name.toUpperCase() === name.toUpperCase())
  if (!pou) return failure(`no POU named ${name}; POUs: ${pous.map((each) => each.name).join(', ')}`)
  const body = pou.body
  if (body.language === 'fbd') return { stdout: `${fbdBodySt(fbdRungOf(body.value))}\n`, stderr: '', exitCode: 0 }
  if (body.language === 'ld') {
    const rungs = ladderRungsOf(body.value)
    const text = rungs.map((rung) => `(* rung ${rung.id} *)\n${ladderRungSt(rung)}`).join('\n\n')
    return { stdout: `${text}\n`, stderr: '', exitCode: 0 }
  }
  return failure(`${pou.name} is written in ${body.language}: its file is already the code the compiler reads`)
}
