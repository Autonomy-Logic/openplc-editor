/**
 * A release of the agent's skills as it is published: a signed zip, laid out and signed like a vendor package
 * (`manifest.json`, `signature.json`, every other file hashed in the signature), with the skills under `skills/`.
 * Verification decides with the same shared core as vendor packages; only the two primitives are injected.
 */
import JSZip from 'jszip'

import {
  MANIFEST_FILENAME,
  resolveSignatureMaterial,
  SIGNATURE_FILENAME,
  type TrustedKeys,
  verifyFileSet,
  verifyManifestIdentity,
} from '../utils/vpp/package-verification-core'

export const SKILL_ARCHIVE_LIMITS = {
  maxArchiveBytes: 5 * 1024 * 1024,
  maxEntryCount: 500,
  maxExtractedBytes: 20 * 1024 * 1024,
} as const

const SKILLS_FOLDER = 'skills/'
const VERSION = /^\d+\.\d+\.\d+$/
const PACKAGE_ID = /^[a-z0-9][a-z0-9-]{1,63}$/
const SAFE_PATH = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/

/** The two primitives a platform supplies; either may answer later. */
export interface SkillCrypto {
  sha256Hex(bytes: Uint8Array): string | Promise<string>
  verifyEd25519(publicKeyPem: string, signature: Uint8Array, message: Uint8Array): boolean | Promise<boolean>
}

export interface SkillManifest {
  id: string
  version: string
  minEditorVersion: string
  maxEditorVersion?: string
}

export type VerifiedSkillArchive =
  | { ok: true; manifest: SkillManifest; files: Map<string, string> }
  | { ok: false; error: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)

/** The identity and editor range of a manifest, or why it is not one. */
export function readSkillManifest(json: unknown): SkillManifest | string {
  const block = isRecord(json) ? json.package : undefined
  if (!isRecord(block)) return 'manifest.json is missing its package block'
  const id = text(block.id)
  const version = text(block.version)
  const minEditorVersion = text(block.minEditorVersion)
  const maxEditorVersion = text(block.maxEditorVersion)
  if (id === undefined || !PACKAGE_ID.test(id)) return 'manifest.json has no valid package id'
  if (version === undefined || !VERSION.test(version)) return 'manifest.json has no valid version'
  if (minEditorVersion === undefined || !VERSION.test(minEditorVersion)) {
    return 'manifest.json has no valid minEditorVersion'
  }
  if (block.maxEditorVersion !== undefined && (maxEditorVersion === undefined || !VERSION.test(maxEditorVersion))) {
    return 'manifest.json has no valid maxEditorVersion'
  }
  return { id, version, minEditorVersion, ...(maxEditorVersion === undefined ? {} : { maxEditorVersion }) }
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8').decode(bytes))
    return parsed
  } catch {
    return undefined
  }
}

/**
 * Verifies a skills archive held in memory and returns the files under `skills/`, by their path inside that folder.
 * Fail-closed: an unsigned, altered, oversized or unreadable archive yields no file at all.
 */
export async function verifySkillArchive(
  archive: Uint8Array,
  trustedKeys: TrustedKeys,
  crypto: SkillCrypto,
): Promise<VerifiedSkillArchive> {
  if (archive.byteLength === 0) return { ok: false, error: 'the archive is empty' }
  if (archive.byteLength > SKILL_ARCHIVE_LIMITS.maxArchiveBytes) return { ok: false, error: 'the archive is too large' }
  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(archive)
  } catch {
    return { ok: false, error: 'not a readable archive' }
  }
  const entries = Object.values(zip.files).filter((entry) => !entry.dir)
  if (entries.length > SKILL_ARCHIVE_LIMITS.maxEntryCount) return { ok: false, error: 'the archive has too many files' }
  const files = new Map<string, Uint8Array>()
  let total = 0
  for (const entry of entries) {
    if (entry.name !== SIGNATURE_FILENAME && !SAFE_PATH.test(entry.name)) {
      return { ok: false, error: `unsafe path in the archive: ${entry.name}` }
    }
    const bytes = await entry.async('uint8array')
    total += bytes.byteLength
    if (total > SKILL_ARCHIVE_LIMITS.maxExtractedBytes) return { ok: false, error: 'the archive is too large' }
    files.set(entry.name, bytes)
  }

  const signatureBytes = files.get(SIGNATURE_FILENAME)
  const manifestBytes = files.get(MANIFEST_FILENAME)
  if (!signatureBytes) return { ok: false, error: 'the archive is not signed' }
  if (!manifestBytes) return { ok: false, error: 'the archive has no manifest.json' }
  const material = resolveSignatureMaterial(parseJson(signatureBytes), trustedKeys)
  if ('valid' in material) return { ok: false, error: material.error ?? 'invalid signature' }
  if (!(await crypto.verifyEd25519(material.publicKeyPem, material.signature, material.signedBytes))) {
    return { ok: false, error: 'invalid signature' }
  }
  const hashes = new Map<string, string>()
  for (const [name, bytes] of files) {
    if (name !== SIGNATURE_FILENAME) hashes.set(name, await crypto.sha256Hex(bytes))
  }
  const fileSet = verifyFileSet(material.payload, hashes)
  if (!fileSet.valid) return { ok: false, error: fileSet.error ?? 'the contents do not match the signature' }
  const manifestJson = parseJson(manifestBytes)
  const identity = verifyManifestIdentity(material.payload, manifestJson)
  if (!identity.valid) return { ok: false, error: identity.error ?? 'manifest.json disagrees with the signature' }
  const manifest = readSkillManifest(manifestJson)
  if (typeof manifest === 'string') return { ok: false, error: manifest }

  const skills = new Map<string, string>()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  for (const [name, bytes] of files) {
    if (!name.startsWith(SKILLS_FOLDER)) continue
    try {
      skills.set(name.slice(SKILLS_FOLDER.length), decoder.decode(bytes))
    } catch {
      return { ok: false, error: `not a text file: ${name}` }
    }
  }
  if (skills.size === 0) return { ok: false, error: 'the archive holds no skills' }
  return { ok: true, manifest, files: skills }
}

const hex = (bytes: ArrayBuffer): string =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('')

function spkiFromPem(pem: string): Uint8Array {
  const body = pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '')
  return Uint8Array.from(atob(body), (char) => char.charCodeAt(0))
}

/** The primitives on WebCrypto, for a secure context (the desktop editor, Node). */
export const webCryptoSkillCrypto: SkillCrypto = {
  sha256Hex: async (bytes) => hex(await globalThis.crypto.subtle.digest('SHA-256', bytes)),
  verifyEd25519: async (publicKeyPem, signature, message) => {
    try {
      const subtle = globalThis.crypto.subtle
      const key = await subtle.importKey('spki', spkiFromPem(publicKeyPem), { name: 'Ed25519' }, false, ['verify'])
      return await subtle.verify({ name: 'Ed25519' }, key, signature, message)
    } catch {
      return false
    }
  },
}
