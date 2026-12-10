import { Buffer } from 'node:buffer'

import type { PLCProjectCertificate } from '@root/backend/shared/types/PLC/open-plc'

import { craftedPem, PLANT_CA_2025, PLANT_CA_2026 } from '../../__tests__/fixtures/project-certificates'
import { generateProjectCertsHeader } from '../generate-project-certs-header'

/** 2026-12-07 12:00:00 UTC, the build time injected into the header. */
const BUILD_EPOCH = 1796644800

/** The DER bytes of every CERTIFICATE block of `pem`, concatenated in order. */
function der(pem: string): number[] {
  return [...pem.matchAll(/-----BEGIN CERTIFICATE-----([^-]*)-----END CERTIFICATE-----/g)].flatMap((block) => [
    ...Buffer.from(block[1].replace(/\s+/g, ''), 'base64'),
  ])
}

/** The value of PROJECT_CERTS_TIME_FLOOR in `header`, or null. */
function timeFloor(header: string): number | null {
  const match = /^#define PROJECT_CERTS_TIME_FLOOR\b[^\n]*?(\d+)/m.exec(header)
  return match ? Number(match[1]) : null
}

/** Every integer literal of `header`, in order, as numbers. */
function integerLiterals(header: string): number[] {
  return [...header.matchAll(/\b(0[xX][0-9a-fA-F]+|\d+)[uU]?\b/g)].map((match) => Number(match[1]))
}

/** The contents of every C string literal of `header`. */
function stringLiterals(header: string): string[] {
  return [...header.matchAll(/"((?:[^"\\\n]|\\.)*)"/g)].map((match) => match[1])
}

/** Whether `run` appears in `values` as consecutive elements. */
function containsRun(values: number[], run: number[]): boolean {
  for (let start = 0; start + run.length <= values.length; start++) {
    if (run.every((value, offset) => values[start + offset] === value)) return true
  }
  return false
}

/** What `generateProjectCertsHeader` threw for `list`, or "" when it returned. */
function refusal(list: PLCProjectCertificate[]): string {
  try {
    generateProjectCertsHeader(list, BUILD_EPOCH)
    return ''
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

describe('AS-ED-03: the ESP32 certificate header re-checks the list and holds no project text as a literal', () => {
  it('writes names and DER (a bundle as its blocks in order) as byte arrays and the build time, for an empty list too, with no project text in a string literal', () => {
    const list: PLCProjectCertificate[] = [
      { name: 'plant-ca', pem: PLANT_CA_2026 },
      { name: 'plant-ca.bundle', pem: PLANT_CA_2025 + PLANT_CA_2026 },
    ]

    const header = generateProjectCertsHeader(list, BUILD_EPOCH)
    const literals = integerLiterals(header)
    const strings = stringLiterals(header)

    expect({
      bytes: list.map((entry) => ({
        name: containsRun(literals, [...Buffer.from(entry.name, 'utf8')]),
        der: containsRun(literals, der(entry.pem)),
      })),
      floor: timeFloor(header),
      emptyListFloor: timeFloor(generateProjectCertsHeader([], BUILD_EPOCH)),
      textInLiterals: list
        .flatMap((entry) => [entry.name, ...entry.pem.split('\n').filter((line) => line.length > 8)])
        .filter((text) => strings.some((literal) => literal.includes(text))),
    }).toEqual({
      bytes: [
        { name: true, der: true },
        { name: true, der: true },
      ],
      floor: BUILD_EPOCH,
      emptyListFloor: BUILD_EPOCH,
      textInLiterals: [],
    })
  })

  it('stops on an entry named ca1";}static int x=0;/*AS-ED-03*/, naming the entry and the field "name"', () => {
    expect(
      refusal([
        { name: 'plant-ca', pem: PLANT_CA_2026 },
        { name: 'ca1";}static int x=0;/*AS-ED-03*/', pem: PLANT_CA_2026 },
      ]),
    ).toBe(
      'certificate entry 2, field "name": the name breaks the naming rule (1 to 64 letters, digits, underscores, hyphens and dots).',
    )
  })

  it('stops on an entry whose PEM closes a C++ literal, naming the entry and the field "PEM"', () => {
    expect(refusal([{ name: 'plant-ca', pem: craftedPem('AS-ED-03') }])).toBe(
      'certificate entry "plant-ca", field "PEM": not a certificate.',
    )
  })
})
