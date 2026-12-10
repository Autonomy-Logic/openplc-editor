/**
 * The Structured Text sources of the MQTT library for one length set, one source per block, each with the block's
 * help text as its documentation. Every length is written as a numeric literal.
 */
import { MQTT_ERROR_CODES } from '../../../../middleware/shared/utils/mqtt/error-codes'
import type { CompileStlibSource } from '../../library/compile-stlib'
import {
  MQTT_BLOCKS,
  MQTT_CONNECTION,
  type MqttBlock,
  type MqttBlockType,
  type MqttBlockVariable,
  type MqttLibraryLengths,
  type MqttLibraryStruct,
} from './blocks'

/** The codes every MQTT block also reports: NOT_SUPPORTED_ON_TARGET and NOT_AVAILABLE_IN_SIMULATOR. */
const COMMON_CODES = [17, 18]

/** The type as declared in Structured Text. */
const declaredType = (type: MqttBlockType, lengths: MqttLibraryLengths): string =>
  'iec' in type ? type.iec : `STRING(${lengths[type.stringOf]})`

/** The type as the help names it. */
const helpType = (type: MqttBlockType): string => ('iec' in type ? type.iec : 'STRING')

const declarations = (keyword: string, variables: readonly MqttBlockVariable[], lengths: MqttLibraryLengths): string =>
  variables.length === 0
    ? ''
    : `  ${keyword}\n${variables
        .map(
          (v) =>
            `    ${v.name} : ${declaredType(v.type, lengths)}${v.initialValue === undefined ? '' : ` := ${v.initialValue}`};\n`,
        )
        .join('')}  END_VAR\n`

/** One help line per variable: name, type, default and what it does. */
const helpLines = (title: string, variables: readonly MqttBlockVariable[]): string[] =>
  variables.length === 0
    ? []
    : [
        `${title}:`,
        ...variables.map(
          (v) =>
            `- ${v.name} (${helpType(v.type)}${v.initialValue === undefined ? '' : `, default ${v.initialValue}`}): ${v.help}.`,
        ),
      ]

/** The help of `block`: its interface, the error codes ERROR_ID can hold, and the warnings every MQTT block carries. */
export function mqttBlockDocumentation(block: MqttBlock): string {
  const codes = [...block.codes, ...COMMON_CODES]
  return [
    block.summary,
    '',
    ...helpLines('Inputs', block.inputs),
    ...helpLines('Outputs', block.outputs),
    '',
    'Error codes in ERROR_ID:',
    ...MQTT_ERROR_CODES.filter((row) => codes.includes(row.value)).map(
      (row) => `- ${row.value} ${row.cName.replace('OPENPLC_MQTT_ERR_', '')}: ${row.message}.`,
    ),
    '',
    'TLS defaults to TRUE on MQTT_CLIENT; set it to FALSE only on purpose, for a broker that does not offer TLS.',
    'STRING values: each STRING has a fixed length, and assigning a longer text to a shorter STRING cuts the text, ' +
      'as IEC 61131-3 does.',
    'Credentials: a password or key written in the program travels with the project, with the upload to the device ' +
      'and, when the AI assistant is on, with the code context sent to the AI service.',
    "The simulator runs program logic only: the blocks report 'not available in the simulator' (code 18); test " +
      'against a broker with Runtime v4 on your computer, or a board.',
  ].join('\n')
}

/** The Structured Text of `block` for `lengths`. */
function blockSource(block: MqttBlock, lengths: MqttLibraryLengths): string {
  return (
    `FUNCTION_BLOCK ${block.name}\n` +
    declarations('VAR_INPUT', block.inputs, lengths) +
    declarations('VAR_OUTPUT', block.outputs, lengths) +
    declarations(
      'VAR',
      block.locals.map((local) => ({ name: local.name, type: { iec: local.type }, help: '' })),
      lengths,
    ) +
    block.body(lengths) +
    'END_FUNCTION_BLOCK\n'
  )
}

/** The Structured Text declaration of the structure type `type`. */
function structSource(type: MqttLibraryStruct): string {
  return (
    `TYPE ${type.name} : STRUCT\n` +
    type.fields.map((field) => `    ${field.name} : ${field.type};\n`).join('') +
    '  END_STRUCT;\nEND_TYPE\n'
  )
}

/** The library's sources for `lengths`: the MQTT_CONNECTION type, then one per block, MQTT_CLIENT first. */
export function mqttLibrarySources(lengths: MqttLibraryLengths): CompileStlibSource[] {
  return [
    { fileName: `${MQTT_CONNECTION.name.toLowerCase()}.st`, source: structSource(MQTT_CONNECTION) },
    ...MQTT_BLOCKS.map((block) => ({
      fileName: `${block.name.toLowerCase()}.st`,
      source: blockSource(block, lengths),
      documentation: mqttBlockDocumentation(block),
    })),
  ]
}
