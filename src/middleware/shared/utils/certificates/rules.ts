import type { PLCProjectCertificate } from '../../ports/types'

/** Most entries the project certificate list holds. */
export const MAX_PROJECT_CERTIFICATES = 16

/** Most CERTIFICATE blocks one entry holds. */
export const MAX_CERTIFICATE_BLOCKS = 8

/** Most bytes of PEM text one entry holds, counted as UTF-8. */
export const MAX_CERTIFICATE_ENTRY_BYTES = 16 * 1024

/** Most bytes of PEM text the whole list holds, counted as UTF-8. */
export const MAX_CERTIFICATE_LIST_BYTES = 64 * 1024

/** Longest certificate name, in characters. */
export const MAX_CERTIFICATE_NAME_LENGTH = 64

const NAME_CHARACTERS = /^[A-Za-z0-9_.-]+$/
const CERTIFICATE_BEGIN = /-----BEGIN CERTIFICATE-----/g
const CERTIFICATE_BLOCK = /-----BEGIN CERTIFICATE-----([^-]*)-----END CERTIFICATE-----/g
const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/
const PEM_WHITESPACE = /^[ \t\r\n]*$/
const PEM_WHITESPACE_RUN = /[ \t\r\n]+/g
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

const NAMING_RULE_REASON = 'the name breaks the naming rule (1 to 64 letters, digits, underscores, hyphens and dots)'

const encoder = new TextEncoder()

/** UTF-8 byte length of `text`, the measure every certificate limit uses. */
export function certificateTextBytes(text: string): number {
  return encoder.encode(text).length
}

/** `bytes` in KiB with one decimal, as the certificate screen and messages show a size. */
export function formatCertificateKiB(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KiB`
}

/** Total UTF-8 bytes of the PEM text of `list`. */
export function certificateListBytes(list: readonly PLCProjectCertificate[]): number {
  return list.reduce((total, entry) => total + certificateTextBytes(entry.pem), 0)
}

/** What breaks the naming rule in a certificate name. */
export type CertificateNameProblem =
  | { kind: 'empty' }
  | { kind: 'too-long'; length: number }
  | { kind: 'invalid-character' }

/** What breaks the naming rule in `name`, or null when it is 1 to 64 letters, digits, underscores, hyphens and dots. */
export function certificateNameProblem(name: string): CertificateNameProblem | null {
  if (name.length === 0) return { kind: 'empty' }
  if (name.length > MAX_CERTIFICATE_NAME_LENGTH) return { kind: 'too-long', length: name.length }
  if (!NAME_CHARACTERS.test(name)) return { kind: 'invalid-character' }
  return null
}

/** The entry of `list` named `name` without regard to letter case, skipping the entry at index `except`. */
export function certificateNamedLike(
  list: readonly PLCProjectCertificate[],
  name: string,
  except = -1,
): PLCProjectCertificate | undefined {
  const wanted = name.toLowerCase()
  return list.find((entry, index) => index !== except && entry.name.toLowerCase() === wanted)
}

/** What breaks the PEM rule or the per-entry limits in a PEM text. */
export type CertificatePemProblem =
  | { kind: 'too-large'; bytes: number }
  | { kind: 'private-key' }
  | { kind: 'too-many-blocks'; blocks: number }
  | { kind: 'not-certificate' }

/**
 * The base64 bodies of the CERTIFICATE blocks of `pem`, whitespace removed, or null when `pem` holds no block,
 * anything but whitespace between blocks, or a body that is not base64.
 */
export function certificateBlockBodies(pem: string): string[] | null {
  const bodies: string[] = []
  let end = 0
  for (const block of pem.matchAll(CERTIFICATE_BLOCK)) {
    if (!PEM_WHITESPACE.test(pem.slice(end, block.index))) return null
    const body = block[1].replace(PEM_WHITESPACE_RUN, '')
    if (!BASE64.test(body) || body.length % 4 !== 0) return null
    bodies.push(body)
    end = block.index + block[0].length
  }
  if (bodies.length === 0 || !PEM_WHITESPACE.test(pem.slice(end))) return null
  return bodies
}

/** The DER bytes of one base64 block body. */
export function certificateBodyDer(body: string): Uint8Array {
  return Uint8Array.from(atob(body), (character) => character.charCodeAt(0))
}

/** True when `text` holds a PEM private key block of any kind. */
export function holdsPrivateKey(text: string): boolean {
  return PRIVATE_KEY_BEGIN.test(text)
}

/** What breaks the PEM rule or the per-entry limits in `pem`, or null; the limits are checked before the text is parsed. */
export function certificatePemProblem(pem: string): CertificatePemProblem | null {
  const bytes = certificateTextBytes(pem)
  if (bytes > MAX_CERTIFICATE_ENTRY_BYTES) return { kind: 'too-large', bytes }
  if (holdsPrivateKey(pem)) return { kind: 'private-key' }
  const blocks = (pem.match(CERTIFICATE_BEGIN) ?? []).length
  if (blocks > MAX_CERTIFICATE_BLOCKS) return { kind: 'too-many-blocks', blocks }
  if (certificateBlockBodies(pem) === null) return { kind: 'not-certificate' }
  return null
}

/** An entry of a certificate list that breaks a rule or a limit, as the open and the generators report it. */
export interface CertificateEntryIssue {
  /** 1-based position of the entry in the list. */
  position: number
  /** The entry's name when it keeps the naming rule, else null. */
  name: string | null
  field: 'name' | 'PEM'
  /** Why the entry is refused, in lower case and without a final stop. */
  reason: string
}

function pemReason(problem: CertificatePemProblem): string {
  switch (problem.kind) {
    case 'too-large':
      return `the entry is ${formatCertificateKiB(problem.bytes)}; one certificate entry holds at most 16 KiB`
    case 'private-key':
      return 'the entry holds a private key, and private keys are not stored in the certificate list'
    case 'too-many-blocks':
      return `the entry holds ${problem.blocks} certificate blocks; one entry holds at most ${MAX_CERTIFICATE_BLOCKS}`
    case 'not-certificate':
      return 'not a certificate'
  }
}

function fieldOf(entry: unknown, key: 'name' | 'pem'): unknown {
  if (typeof entry !== 'object' || entry === null) return undefined
  const value: unknown = Object.getOwnPropertyDescriptor(entry, key)?.value
  return value
}

/**
 * The first entry of `list` that breaks the naming rule, the case-insensitive uniqueness of names, the PEM rule or a
 * limit, or null when the whole list keeps them. `list` may come straight from a project file, so entries are unknown.
 */
export function findCertificateListIssue(list: readonly unknown[]): CertificateEntryIssue | null {
  const names: string[] = []
  let totalBytes = 0
  for (const [index, entry] of list.entries()) {
    const rawName = fieldOf(entry, 'name')
    const name = typeof rawName === 'string' && certificateNameProblem(rawName) === null ? rawName : null
    const issue = (field: CertificateEntryIssue['field'], reason: string): CertificateEntryIssue => ({
      position: index + 1,
      name,
      field,
      reason,
    })

    if (index >= MAX_PROJECT_CERTIFICATES) {
      return issue('PEM', `the list holds at most ${MAX_PROJECT_CERTIFICATES} certificates`)
    }
    if (name === null) return issue('name', NAMING_RULE_REASON)
    const twin = names.find((other) => other.toLowerCase() === name.toLowerCase())
    if (twin !== undefined) {
      return issue('name', `the list already holds "${twin}", and names are compared without regard to case`)
    }
    names.push(name)

    const pem = fieldOf(entry, 'pem')
    if (typeof pem !== 'string') return issue('PEM', 'not a certificate')
    const bytes = certificateTextBytes(pem)
    if (bytes > MAX_CERTIFICATE_ENTRY_BYTES) return issue('PEM', pemReason({ kind: 'too-large', bytes }))
    totalBytes += bytes
    if (totalBytes > MAX_CERTIFICATE_LIST_BYTES) {
      return issue(
        'PEM',
        `with this entry the list holds ${formatCertificateKiB(totalBytes)}; the list holds at most 64 KiB in total`,
      )
    }
    const problem = certificatePemProblem(pem)
    if (problem !== null) return issue('PEM', pemReason(problem))
  }
  return null
}

/**
 * Throws when `list` breaks a certificate rule, naming the first such entry (by name when its name keeps the naming
 * rule, else by its 1-based position) and the field, as the build generators stop on it.
 */
export function assertCertificateList(list: readonly unknown[]): void {
  const issue = findCertificateListIssue(list)
  if (issue === null) return
  const entry = issue.name !== null ? `"${issue.name}"` : String(issue.position)
  throw new Error(`certificate entry ${entry}, field "${issue.field}": ${issue.reason}.`)
}
