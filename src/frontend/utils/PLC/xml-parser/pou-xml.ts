import type {
  PLCPou,
  PLCVariable,
  PouLanguage,
  PouType,
  VariableClass,
} from '../../../../middleware/shared/ports/types'
import { lookupBaseTypeByXmlElement } from '../../iec-types-registry'
import { parseFbdXml } from './language/fbd-xml'
import { LadderParseContext, parseLadderXml } from './language/ladder-xml'
import { extractXhtmlText, parseDocumentationXml, parseVariableXml } from './variable-xml'
import { asArray, asRecord, asString } from './xml-node'

const VAR_GROUP_TO_CLASS: Record<string, VariableClass> = {
  inputVars: 'input',
  outputVars: 'output',
  inOutVars: 'inOut',
  externalVars: 'external',
  localVars: 'local',
  tempVars: 'temp',
}

// Written by the generator for a Python or C++ body, which travels as plain <ST>.
const POU_BODY_LANGUAGE_DATA_NAME = 'openplc.org/pou-body-language'

const TEXT_BODY_LANGUAGES: readonly PouLanguage[] = ['st', 'python', 'cpp']

function parseTextBodyLanguage(pouName: string, addDataXml: unknown): { language: PouLanguage; warnings: string[] } {
  const entry = asArray(asRecord(addDataXml).data)
    .map(asRecord)
    .find((item) => item['@name'] === POU_BODY_LANGUAGE_DATA_NAME)
  if (!entry) return { language: 'st', warnings: [] }
  const value = asString(asRecord(entry.bodyLanguage)['@value'])
  const language = TEXT_BODY_LANGUAGES.find((candidate) => candidate === value)
  if (language) return { language, warnings: [] }
  return { language: 'st', warnings: [`POU "${pouName}": unknown body language "${value}", imported as ST`] }
}

const POU_TYPE_FROM_XML: Record<string, PouType> = {
  program: 'program',
  function: 'function',
  functionBlock: 'function-block',
}

// Reverse of `oldEditorParseInterface` (xml-generator/old-editor/pou-xml.ts).
export function parseInterfaceXml(interfaceXml: unknown): { variables: PLCVariable[]; returnType?: string } {
  const iface = asRecord(interfaceXml)
  const variables: PLCVariable[] = []

  for (const [group, variableClass] of Object.entries(VAR_GROUP_TO_CLASS)) {
    const groupXml = asRecord(iface[group])
    for (const varXml of asArray(groupXml.variable)) {
      variables.push(parseVariableXml(varXml, variableClass))
    }
  }

  if (!iface.returnType) return { variables }

  const returnTypeXml = asRecord(iface.returnType)
  if ('derived' in returnTypeXml) {
    return { variables, returnType: asString(asRecord(returnTypeXml.derived)['@name']) }
  }
  const tag = Object.keys(returnTypeXml)[0]
  return { variables, returnType: tag !== undefined ? (lookupBaseTypeByXmlElement(tag)?.name ?? tag) : undefined }
}

export type PouHeader = Pick<PLCPou, 'name' | 'pouType' | 'interface' | 'documentation'>

// Every POU's interface, read ahead of the bodies so a ladder block can be resolved against a POU declared after it.
export function parsePouHeadersXml(pouXml: unknown): PouHeader[] {
  return asArray(pouXml).flatMap((entryRaw) => {
    const entry = asRecord(entryRaw)
    const pouType = POU_TYPE_FROM_XML[asString(entry['@pouType'])]
    if (!pouType) return []
    const { variables, returnType } = parseInterfaceXml(entry.interface)
    return [
      {
        name: asString(entry['@name']),
        pouType,
        interface: { variables, ...(returnType !== undefined ? { returnType } : {}) },
        documentation: parseDocumentationXml(entry.documentation),
      },
    ]
  })
}

// Reverse of `oldEditorParsePousToXML`. ST/IL/LD/FBD bodies all parse in
// full; SFC and codesys-dialect bodies are surfaced as a non-fatal warning
// and the POU is skipped — this importer's scope is the old-editor dialect
// only (see xml-parser/index.ts).
export function parsePousXml(
  pouXml: unknown,
  ladderContext?: LadderParseContext,
): { pous: PLCPou[]; warnings: string[] } {
  const pous: PLCPou[] = []
  const warnings: string[] = []

  for (const entryRaw of asArray(pouXml)) {
    const entry = asRecord(entryRaw)
    const name = asString(entry['@name'])
    const pouTypeXml = asString(entry['@pouType'])
    const type = POU_TYPE_FROM_XML[pouTypeXml]
    if (!type) {
      warnings.push(`POU "${name}": unrecognized pouType "${pouTypeXml}", skipped`)
      continue
    }

    const body = asRecord(entry.body)
    const { variables, returnType } = parseInterfaceXml(entry.interface)
    const documentation = parseDocumentationXml(entry.documentation)
    const pouInterface = { variables, ...(returnType !== undefined ? { returnType } : {}) }

    if (body.ST !== undefined) {
      const { language, warnings: bodyLanguageWarnings } = parseTextBodyLanguage(name, entry.addData)
      warnings.push(...bodyLanguageWarnings)
      pous.push({
        name,
        pouType: type,
        interface: pouInterface,
        body: { language, value: extractXhtmlText(body.ST) },
        documentation,
      })
      continue
    }
    if (body.IL !== undefined) {
      pous.push({
        name,
        pouType: type,
        interface: pouInterface,
        body: { language: 'il', value: extractXhtmlText(body.IL) },
        documentation,
      })
      continue
    }
    if (body.LD !== undefined) {
      const { body: ldBody, warnings: ldWarnings } = parseLadderXml(name, body.LD, ladderContext)
      warnings.push(...ldWarnings)
      pous.push({
        name,
        pouType: type,
        interface: pouInterface,
        body: { language: 'ld', value: ldBody },
        documentation,
      })
      continue
    }
    if (body.FBD !== undefined) {
      const { body: fbdBody, warnings: fbdWarnings } = parseFbdXml(name, body.FBD)
      warnings.push(...fbdWarnings)
      pous.push({
        name,
        pouType: type,
        interface: pouInterface,
        body: { language: 'fbd', value: fbdBody },
        documentation,
      })
      continue
    }
    if (body.SFC !== undefined) {
      warnings.push(`POU "${name}": Sequential Function Chart is not supported by the importer, skipped`)
      continue
    }
    warnings.push(`POU "${name}": no recognized body language found, skipped`)
  }

  return { pous, warnings }
}
