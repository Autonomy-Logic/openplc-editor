import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { freshDirectory } from './editor-session'

export const RUNTIME_V4 = 'OpenPLC Runtime v4'
export const SIMULATOR = 'OpenPLC Simulator'

/** One variable of a resource global or global variable list entry in `project.json`. */
export interface JsonVariable {
  name: string
  class?: 'global'
  type: { definition: 'base-type'; value: string }
  location: string
  documentation: string
  initialValue: null
}

/** The parts of a generated project that differ between fixtures. */
export interface ProjectSpec {
  name: string
  board: string
  /** POU files under `pous/`, by relative path (for example `programs/main.st`). */
  pous: Record<string, string>
  /** Program instances run by `task0`, as `[instance, program]`. */
  instances: Array<[string, string]>
  globalVariables?: JsonVariable[]
  globalVariableLists?: Array<{ name: string; variables: JsonVariable[] }>
  /** Modbus TCP remote devices, written to `devices/remote/<name>.json`. */
  remoteDevices?: object[]
  taskInterval?: string
  /** Variables the debugger watches, by POU name. */
  debugVariables?: Record<string, string[]>
}

/** A base-type variable as `project.json` stores it. */
export const jsonVariable = (name: string, type: string, variableClass?: 'global'): JsonVariable => ({
  name,
  ...(variableClass === undefined ? {} : { class: variableClass }),
  type: { definition: 'base-type', value: type },
  location: '',
  documentation: '',
  initialValue: null,
})

/** Writes `spec` as a project folder under a new temporary directory and returns the folder. */
export function writeProject(spec: ProjectSpec): string {
  const path = join(freshDirectory(spec.name), 'project')
  mkdirSync(join(path, 'devices', 'remote'), { recursive: true })
  for (const sub of ['programs', 'functions', 'function-blocks'])
    mkdirSync(join(path, 'pous', sub), { recursive: true })
  writeFileSync(
    join(path, 'project.json'),
    JSON.stringify({
      meta: { name: spec.name, type: 'plc-project' },
      data: {
        dataTypes: [],
        globalVariableLists: spec.globalVariableLists ?? [],
        pous: [],
        configuration: {
          resource: {
            tasks: [{ name: 'task0', triggering: 'Cyclic', interval: spec.taskInterval ?? 'T#20ms', priority: 1 }],
            instances: spec.instances.map(([name, program]) => ({ name, task: 'task0', program })),
            globalVariables: spec.globalVariables ?? [],
          },
        },
        libraries: [],
        debugVariables: { global: [], pous: spec.debugVariables ?? {} },
      },
    }),
  )
  writeFileSync(
    join(path, 'devices', 'configuration.json'),
    JSON.stringify({
      deviceBoard: spec.board,
      communicationPort: '',
      runtimeIpAddress: spec.board === RUNTIME_V4 ? '127.0.0.1' : '',
      selectedPlatformOptions: {},
    }),
  )
  writeFileSync(join(path, 'devices', 'pin-mapping.json'), '{}')
  for (const [file, text] of Object.entries(spec.pous)) writeFileSync(join(path, 'pous', file), text)
  for (const device of spec.remoteDevices ?? []) {
    const name = Reflect.get(device, 'name')
    writeFileSync(join(path, 'devices', 'remote', `${String(name)}.json`), JSON.stringify(device))
  }
  return path
}

const POINT_TYPE: Record<string, string> = {
  '2': 'Digital Input (Discrete Input)',
  '15': 'Digital Output (Multiple Coils)',
  '4': 'Analog Input (Input Register)',
  '16': 'Analog Output (Multiple Registers)',
}

/** A generated I/O project: its folder and the located variables of `main`, in declaration order. */
export interface LocatedIoProject {
  path: string
  variables: string[]
}

/**
 * Writes a Runtime v4 project with `devices` Modbus TCP remote devices, each with `bits` discrete inputs and coils and
 * `words` input and holding registers, and a `main` program declaring one located variable per point.
 */
export function writeLocatedIoProject(name: string, devices: number, bits: number, words: number): LocatedIoProject {
  const counters: Record<string, number> = { '%IX': 0, '%QX': 0, '%IW': 0, '%QW': 0 }
  const remoteDevices: object[] = []
  const declarations: string[] = []
  const logic: string[] = []
  const variables: string[] = []
  for (let device = 0; device < devices; device++) {
    const locations: Record<string, string[]> = { '2': [], '15': [], '4': [], '16': [] }
    const ioGroups: object[] = []
    const groups: Array<[string, number, number, string, boolean]> = [
      ['2', bits, 512, '%IX', true],
      ['15', bits, 512, '%QX', true],
      ['4', words, 100, '%IW', false],
      ['16', words, 100, '%QW', false],
    ]
    for (const [functionCode, total, chunk, prefix, isBit] of groups) {
      for (let offset = 0, group = 0; offset < total; offset += chunk, group++) {
        const length = Math.min(chunk, total - offset)
        const id = `d${device}_fc${functionCode}_g${group}`
        const ioPoints: object[] = []
        for (let i = 0; i < length; i++) {
          const n = counters[prefix]++
          const iecLocation = isBit ? `${prefix}${Math.floor(n / 8)}.${n % 8}` : `${prefix}${n}`
          ioPoints.push({
            id: `${id}_${i}`,
            name: `${id}_${i}`,
            type: POINT_TYPE[functionCode],
            iecLocation,
            alias: '',
          })
          locations[functionCode].push(iecLocation)
        }
        ioGroups.push({
          id,
          name: id,
          functionCode,
          cycleTime: 100,
          offset: String(offset),
          length,
          errorHandling: 'keep-last-value',
          ioPoints,
        })
      }
    }
    remoteDevices.push({
      name: `SLAVE${device}`,
      protocol: 'modbus-tcp',
      modbusTcpConfig: {
        transport: 'tcp',
        host: '127.0.0.1',
        port: 15020 + device,
        slaveId: 1,
        timeout: 1000,
        ioGroups,
      },
    })
    for (let k = 0; k < bits; k++) {
      declarations.push(`    di_${device}_${k} : BOOL AT ${locations['2'][k]};`)
      declarations.push(`    do_${device}_${k} : BOOL AT ${locations['15'][k]};`)
      variables.push(`di_${device}_${k}`, `do_${device}_${k}`)
      logic.push(`do_${device}_${k} := NOT di_${device}_${k};`)
    }
    for (let k = 0; k < words; k++) {
      declarations.push(`    ai_${device}_${k} : INT AT ${locations['4'][k]};`)
      declarations.push(`    ao_${device}_${k} : INT AT ${locations['16'][k]};`)
      variables.push(`ai_${device}_${k}`, `ao_${device}_${k}`)
      logic.push(`ao_${device}_${k} := ai_${device}_${k} + 1;`)
    }
  }
  const main = `PROGRAM main\n  VAR\n${declarations.join('\n')}\n  END_VAR\n\n${logic.join('\n')}\n\nEND_PROGRAM\n`
  const path = writeProject({
    name,
    board: RUNTIME_V4,
    pous: { 'programs/main.st': main },
    instances: [['instance0', 'main']],
    remoteDevices,
  })
  return { path, variables }
}
