import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { jsonVariable, SIMULATOR, writeProject } from './large-project'

/** Elements of the large array `main.seq`; element `i` holds `i * 7 + 3`. */
export const SEQ_LENGTH = 100000
/** Variables `v0..` of the ST program and `w0..` of the IL program; variable `k` holds `k * 3 + 1`. */
export const SOURCE_VARIABLES = 300
/** Rungs of the LD program; rung `k` reads `x_k` (TRUE for even `k`) into `y_k`. */
export const LD_RUNGS = 60
/**
 * Cells of the FBD program, below a first row wiring the global `g_ext` into `e_copy`; cell `k` wires `b_k` (TRUE for
 * even `k`) through NOT into `q_k`, beside `n_k = 3k + 1`.
 */
export const FBD_CELLS = 40
/** Vertical distance between two FBD cells, in flow units. */
export const FBD_CELL_HEIGHT = 160
/** Value `main` writes to the global `g_ext` every scan. */
export const EXTERNAL_VALUE = 777

const ON = (k: number): string => (k % 2 === 0 ? 'TRUE' : 'FALSE')

const MAIN = `PROGRAM main
  VAR_EXTERNAL
    g_ext : INT;
    gx_on : BOOL;
  END_VAR
  VAR
    seq : ARRAY[0..${SEQ_LENGTH - 1}] OF DINT;
    grid : ARRAY[0..2, 0..3] OF INT;
    cells : ARRAY[0..1, 0..2] OF cnt;
    scans : UDINT;
    i : DINT;
    j : DINT;
  END_VAR

scans := scans + 1;
g_ext := ${EXTERNAL_VALUE};
gx_on := TRUE;
FOR i := 0 TO ${SEQ_LENGTH - 1} DO
  seq[i] := i * 7 + 3;
END_FOR;
FOR i := 0 TO 2 DO
  FOR j := 0 TO 3 DO
    grid[i, j] := DINT_TO_INT(i * 10 + j);
  END_FOR;
END_FOR;
FOR i := 0 TO 1 DO
  FOR j := 0 TO 2 DO
    cells[i, j](step := DINT_TO_INT(i * 10 + j));
  END_FOR;
END_FOR;

END_PROGRAM
`

const COUNTER_FB = `FUNCTION_BLOCK cnt
  VAR_INPUT
    step : INT;
  END_VAR
  VAR_OUTPUT
    last : INT;
  END_VAR

last := step + 100;

END_FUNCTION_BLOCK
`

const numbered = (prefix: string): string[] => Array.from({ length: SOURCE_VARIABLES }, (_, k) => `${prefix}${k}`)

const stProgram = (): string =>
  `PROGRAM stprog
  VAR_EXTERNAL
    g_ext : INT;
  END_VAR
  VAR
    ext_seen : INT;
${numbered('v')
  .map((name) => `    ${name} : INT;`)
  .join('\n')}
  END_VAR

ext_seen := g_ext;
${numbered('v')
  .map((name, k) => `${name} := ${k * 3 + 1};`)
  .join('\n')}

END_PROGRAM
`

const ilProgram = (): string =>
  `PROGRAM ilprog
  VAR_EXTERNAL
    g_ext : INT;
  END_VAR
  VAR
    il_seen : INT;
${numbered('w')
  .map((name) => `    ${name} : INT;`)
  .join('\n')}
  END_VAR

LD g_ext
ST il_seen
${numbered('w')
  .map((name, k) => `LD ${k * 3 + 1}\nST ${name}`)
  .join('\n')}

END_PROGRAM
`

/** Parses the JSON body that follows the declarations of a graphical POU file. */
function graphicalBody(path: string): unknown {
  const text = readFileSync(path, 'utf8')
  return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
}

/** Rung `k` of the LD program, cloned from a one-contact, one-coil fixture rung, reading `contact` into `coil`. */
function ldRung(template: string, k: number, contact: string, coil: string): unknown {
  const rung: unknown = JSON.parse(
    template
      .replaceAll('rung_motor_ladder_1', `rung_ldprog_${k}`)
      .replaceAll('CONTACT_d7be0e2a-b7a3-469d-8997-c43e38785128', `CONTACT_ld_${k}`)
      .replaceAll('COIL_e6a990ac-1cac-49b8-a410-cf2b10010001', `COIL_ld_${k}`)
      .replaceAll('"Motor"', JSON.stringify(contact))
      .replaceAll('"Lamp"', JSON.stringify(coil)),
  )
  if (typeof rung !== 'object' || rung === null) throw new Error('the template rung is not an object')
  Reflect.set(rung, 'comment', `rung ${k}`)
  const nodes: unknown = Reflect.get(rung, 'nodes')
  if (Array.isArray(nodes)) {
    nodes.forEach((node: unknown, j) => {
      const data: unknown = typeof node === 'object' && node !== null ? Reflect.get(node, 'data') : null
      if (typeof data === 'object' && data !== null) Reflect.set(data, 'numericId', String(1000000 + k * 100 + j))
    })
  }
  return rung
}

const ldProgram = (): string => {
  const fixture = graphicalBody(join(__dirname, '..', 'fixtures', 'project-search', 'motor_ladder.ld'))
  const rungs: unknown = typeof fixture === 'object' && fixture !== null ? Reflect.get(fixture, 'rungs') : null
  if (!Array.isArray(rungs)) throw new Error('motor_ladder.ld has no rungs')
  const template = JSON.stringify(rungs[0])
  const declarations = ['    y_ext : BOOL;']
  const body = [ldRung(template, 0, 'gx_on', 'y_ext')]
  for (let k = 1; k < LD_RUNGS; k++) {
    declarations.push(`    x_${k} : BOOL := ${ON(k)};`, `    y_${k} : BOOL;`)
    body.push(ldRung(template, k, `x_${k}`, `y_${k}`))
  }
  return `PROGRAM ldprog
  VAR_EXTERNAL
    gx_on : BOOL;
  END_VAR
  VAR
${declarations.join('\n')}
  END_VAR

${JSON.stringify({ name: 'ldprog', rungs: body }, null, 2)}
END_PROGRAM
`
}

type Handle = { id: string; type: 'source' | 'target'; position: 'left' | 'right'; x: number; y: number }

/** The handle fields an FBD node stores, at `rel` inside a node placed at `at`. */
function handle({ id, type, position, x, y }: Handle, at: { x: number; y: number }): object {
  return {
    id,
    type,
    position,
    glbPosition: { x: at.x + x, y: at.y + y },
    relPosition: { x, y },
    style: position === 'left' ? { top: y, left: 0 } : { top: y, right: 0 },
  }
}

/** An FBD input or output variable node named `name` of `type`. */
function fbdVariable(
  id: string,
  kind: 'input-variable' | 'output-variable',
  name: string,
  type: string,
  at: { x: number; y: number },
  numericId: number,
): object {
  const isInput = kind === 'input-variable'
  const pin = handle(
    isInput
      ? { id: 'output-variable', type: 'source', position: 'right', x: 112, y: 16 }
      : { id: 'input-variable', type: 'target', position: 'left', x: 0, y: 16 },
    at,
  )
  return {
    id,
    type: kind,
    position: at,
    width: 128,
    height: 32,
    measured: { width: 128, height: 32 },
    draggable: true,
    selectable: true,
    selected: false,
    dragging: false,
    data: {
      numericId: String(numericId),
      executionOrder: 0,
      variant: kind,
      negated: false,
      variable: {
        name,
        class: 'local',
        type: { definition: 'base-type', value: type },
        location: '',
        initialValue: null,
        documentation: '',
        debug: false,
      },
      handles: [pin],
      inputHandles: isInput ? [] : [pin],
      outputHandles: isInput ? [pin] : [],
      ...(isInput ? { outputConnector: pin } : { inputConnector: pin }),
      draggable: true,
      selectable: true,
      deletable: true,
    },
  }
}

/** The NOT function as the library declares it (ANY_BIT input and output), placed at `at`. */
function fbdNot(id: string, at: { x: number; y: number }, numericId: number): object {
  const input = handle({ id: 'IN', type: 'target', position: 'left', x: 0, y: 48 }, at)
  const output = handle({ id: 'OUT', type: 'source', position: 'right', x: 72, y: 48 }, at)
  return {
    id,
    type: 'block',
    position: at,
    width: 72,
    height: 72,
    measured: { width: 72, height: 72 },
    draggable: true,
    selectable: true,
    selected: false,
    dragging: false,
    data: {
      numericId: String(numericId),
      executionOrder: 0,
      executionControl: false,
      variant: {
        name: 'NOT',
        type: 'function',
        variables: [
          { name: 'OUT', class: 'output', type: { definition: 'generic-type', value: 'ANY_BIT' } },
          { name: 'IN', class: 'input', type: { definition: 'generic-type', value: 'ANY_BIT' } },
        ],
        documentation: '',
        extensible: false,
      },
      variable: { name: '' },
      handles: [input, output],
      inputHandles: [input],
      outputHandles: [output],
      inputConnector: input,
      outputConnector: output,
      draggable: true,
      selectable: true,
      deletable: true,
    },
  }
}

/** Numeric id of the NOT block of FBD cell `k`; its output is `_TMP_NOT<id>_OUT` in the debug map. */
export const fbdNotId = (k: number): number => 3000000 + k * 10 + 1

const fbdProgram = (): string => {
  const nodes: object[] = []
  const edges: object[] = []
  const declarations: string[] = []
  for (let k = 0; k < FBD_CELLS; k++) {
    const y = (k + 1) * FBD_CELL_HEIGHT
    const base = 3000000 + k * 10
    nodes.push(
      fbdVariable(`FBD-${k}-in`, 'input-variable', `b_${k}`, 'BOOL', { x: 40, y: y + 20 }, base),
      fbdNot(`FBD-${k}-not`, { x: 260, y }, fbdNotId(k)),
      fbdVariable(`FBD-${k}-out`, 'output-variable', `q_${k}`, 'BOOL', { x: 440, y: y + 32 }, base + 2),
      fbdVariable(`FBD-${k}-int`, 'input-variable', `n_${k}`, 'INT', { x: 40, y: y + 100 }, base + 9),
    )
    edges.push(
      {
        id: `FBDE-${k}-in`,
        source: `FBD-${k}-in`,
        sourceHandle: 'output-variable',
        target: `FBD-${k}-not`,
        targetHandle: 'IN',
      },
      {
        id: `FBDE-${k}-not`,
        source: `FBD-${k}-not`,
        sourceHandle: 'OUT',
        target: `FBD-${k}-out`,
        targetHandle: 'input-variable',
      },
    )
    declarations.push(`    b_${k} : BOOL := ${ON(k)};`, `    q_${k} : BOOL;`, `    n_${k} : INT := ${3 * k + 1};`)
  }
  const extY = 0
  nodes.push(
    fbdVariable('FBD-ext-in', 'input-variable', 'g_ext', 'INT', { x: 40, y: extY + 20 }, 3999990),
    fbdVariable('FBD-ext-out', 'output-variable', 'e_copy', 'INT', { x: 440, y: extY + 20 }, 3999991),
  )
  edges.push({
    id: 'FBDE-ext',
    source: 'FBD-ext-in',
    sourceHandle: 'output-variable',
    target: 'FBD-ext-out',
    targetHandle: 'input-variable',
  })
  return `PROGRAM fbdprog
  VAR_EXTERNAL
    g_ext : INT;
  END_VAR
  VAR
    e_copy : INT;
${declarations.join('\n')}
  END_VAR

${JSON.stringify({ name: 'fbdprog', rung: { comment: '', nodes, edges, selectedNodes: [] } }, null, 2)}
END_PROGRAM
`
}

/**
 * Writes an OpenPLC Simulator project for the debugger: `main` (large and 2-D arrays, writer of the globals `g_ext` and
 * `gx_on`) and `stprog`, `ilprog`, `ldprog`, `fbdprog`, each reading a global through VAR_EXTERNAL.
 */
export function writeDebugProject(name: string): string {
  return writeProject({
    name,
    board: SIMULATOR,
    taskInterval: 'T#50ms',
    pous: {
      'programs/main.st': MAIN,
      'function-blocks/cnt.st': COUNTER_FB,
      'programs/stprog.st': stProgram(),
      'programs/ilprog.il': ilProgram(),
      'programs/ldprog.ld': ldProgram(),
      'programs/fbdprog.fbd': fbdProgram(),
    },
    instances: [
      ['instance0', 'main'],
      ['instance1', 'stprog'],
      ['instance2', 'ilprog'],
      ['instance3', 'ldprog'],
      ['instance4', 'fbdprog'],
    ],
    globalVariables: [jsonVariable('g_ext', 'INT'), jsonVariable('gx_on', 'BOOL')],
    debugVariables: { main: ['seq', 'grid', 'cells', 'scans'] },
  })
}
