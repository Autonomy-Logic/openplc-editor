import { createHash, createPrivateKey, createPublicKey, type KeyObject, sign } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'

import JSZip from 'jszip'

import { extractVppArchive } from '../../../package-manager/extract-vpp-archive'
import {
  canonicalize,
  encodeUtf8,
  SIGNATURE_FILENAME,
  type SignaturePayload,
} from '../../../../shared/utils/vpp/package-verification-core'

/** An Ed25519 key pair for signing synthetic packages, with its public key in the forms the verifiers take. */
export interface TestSigningKey {
  keyId: string
  privateKey: KeyObject
  publicKeyPem: string
  publicKeyDer: Uint8Array
}

const PKCS8_ED25519_PREFIX = '302e020100300506032b657004220420'

/** A deterministic Ed25519 key whose 32-byte private seed is @p seedHex. */
export function testSigningKey(keyId: string, seedHex: string): TestSigningKey {
  const privateKey = createPrivateKey({
    key: Buffer.from(PKCS8_ED25519_PREFIX + seedHex, 'hex'),
    format: 'der',
    type: 'pkcs8',
  })
  const publicKey = createPublicKey(privateKey)
  return {
    keyId,
    privateKey,
    publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
    publicKeyDer: new Uint8Array(publicKey.export({ format: 'der', type: 'spki' })),
  }
}

/** The SPKI DER bytes of a PEM public key. */
export function pemToDer(pem: string): Uint8Array {
  return new Uint8Array(createPublicKey(pem).export({ format: 'der', type: 'spki' }))
}

/** The throwaway key standing in for the third-party `untrusted-dev` signing key. */
export const UNTRUSTED_KEY = testSigningKey(
  'untrusted-dev',
  '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
)
export const UNTRUSTED_PACKAGE_ID = 'com.example.untrusted'
export const UNTRUSTED_BOARD = 'UNTRUSTED'

/** The Autonomy-signed catalog package kept as a fixture, and the board it provides. */
export const FX3U_VPP = join(__dirname, 'com.openplc.fx3u-compatible-2.1.0.vpp')
export const FX3U_PACKAGE_ID = 'com.openplc.fx3u-compatible'
export const FX3U_BOARD = 'FX3U-14M / LE3U-14M'
export const FX3U_KEY_ID = 'openplc-2026'

/** Options of `signTestPackage`; every field has a default that gives the `untrusted-dev` package. */
export interface SignTestPackageOptions {
  /** The key that signs; `UNTRUSTED_KEY` by default. */
  key?: TestSigningKey
  /** The `keyId` written in the payload; the signing key's id by default. */
  keyId?: string
  packageId?: string
  /** The `packageId` written in the payload; `packageId` by default. */
  signedPackageId?: string
  version?: string
  boardName?: string
  /** Replaces the default files (a manifest naming the package and one plugin source). */
  files?: Record<string, string>
  /** Files written or rewritten after signing. */
  alter?: Record<string, string>
}

/** A package directory written by `signTestPackage`, with what was signed. */
export interface SignedTestPackage {
  dir: string
  payload: SignaturePayload
  /** The canonical payload bytes the signature covers. */
  signedBytes: Uint8Array
}

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

function writeFile(path: string, content: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

/** The manifest and plugin source of a runtime-v4 package providing one board. */
export function defaultPackageFiles(packageId: string, version: string, boardName: string): Record<string, string> {
  return {
    'manifest.json': JSON.stringify({
      formatVersion: '1.0',
      package: { id: packageId, name: boardName, version },
      devices: [
        { id: 'board', name: boardName, target: { type: 'runtime-v4' }, hal: { pluginEntry: 'plugin/main.c' } },
      ],
    }),
    'plugin/main.c': 'int vpp_init(void) { return 0; }',
  }
}

/** Writes a signed package directory at @p dir; with no options, the `untrusted-dev` package. */
export function signTestPackage(dir: string, options: SignTestPackageOptions = {}): SignedTestPackage {
  const key = options.key ?? UNTRUSTED_KEY
  const packageId = options.packageId ?? UNTRUSTED_PACKAGE_ID
  const version = options.version ?? '1.0.0'
  const files = options.files ?? defaultPackageFiles(packageId, version, options.boardName ?? UNTRUSTED_BOARD)

  const hashes: Record<string, string> = {}
  for (const [rel, content] of Object.entries(files)) {
    writeFile(join(dir, rel), content)
    hashes[rel] = sha256Hex(encodeUtf8(content))
  }

  const payload: SignaturePayload = {
    formatVersion: '1.0',
    alg: 'ed25519',
    keyId: options.keyId ?? key.keyId,
    packageId: options.signedPackageId ?? packageId,
    version,
    signedAt: '2026-06-01T00:00:00.000Z',
    files: hashes,
  }
  const signedBytes = encodeUtf8(canonicalize(payload))
  const signature = sign(null, signedBytes, key.privateKey).toString('base64')
  writeFile(join(dir, SIGNATURE_FILENAME), JSON.stringify({ ...payload, signature }, null, 2))

  for (const [rel, content] of Object.entries(options.alter ?? {})) {
    writeFile(join(dir, rel), content)
  }
  return { dir, payload, signedBytes }
}

/** Every regular file under @p dir, as sorted POSIX paths relative to it. */
export function listFiles(dir: string, under = dir): string[] {
  return readdirSync(under, { withFileTypes: true })
    .flatMap((entry) => {
      const path = join(under, entry.name)
      if (entry.isDirectory()) return listFiles(dir, path)
      return entry.isFile() ? [relative(dir, path).split(sep).join('/')] : []
    })
    .sort()
}

/** Zips the package directory @p dir into the `.vpp` file @p vppPath. */
export async function zipPackage(dir: string, vppPath: string): Promise<string> {
  const zip = new JSZip()
  for (const rel of listFiles(dir)) zip.file(rel, new Uint8Array(readFileSync(join(dir, rel))))
  writeFile(vppPath, await zip.generateAsync({ type: 'uint8array' }))
  return vppPath
}

/** Extracts the fx3u fixture into @p dest, an absolute path. */
export async function extractFx3u(dest: string): Promise<string> {
  mkdirSync(dest, { recursive: true })
  await extractVppArchive(FX3U_VPP, dest)
  return dest
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The registry entries of @p packagesDir, keyed by package id. */
export function readRegistryPackages(packagesDir: string): Record<string, unknown> {
  const path = join(packagesDir, 'registry.json')
  if (!existsSync(path)) return {}
  const raw: unknown = JSON.parse(readFileSync(path, 'utf-8'))
  return isRecord(raw) && isRecord(raw.packages) ? raw.packages : {}
}

/** Copies @p sourceDir into @p packagesDir and registers it, as a user adding a folder by hand would. */
export function installByHand(packagesDir: string, packageId: string, sourceDir: string, devices: string[]): string {
  const target = join(packagesDir, packageId)
  cpSync(sourceDir, target, { recursive: true })
  const packages = {
    ...readRegistryPackages(packagesDir),
    [packageId]: { version: '1.0.0', installedAt: '2026-06-01T00:00:00.000Z', path: target, devices },
  }
  writeFile(join(packagesDir, 'registry.json'), JSON.stringify({ formatVersion: '1.0', packages }, null, 2))
  return target
}

export interface RawZipEntry {
  name: string
  content: string
  mode?: number
  versionMadeBy?: number
  externalFileAttributes?: number
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let value = 0xffffffff
  for (const byte of bytes) {
    value = CRC32_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8)
  }
  return (value ^ 0xffffffff) >>> 0
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0))
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.length
  }
  return out
}

function localHeader(name: Uint8Array, data: Uint8Array, crc: number): Uint8Array {
  const header = new Uint8Array(30 + name.length)
  const view = new DataView(header.buffer)
  view.setUint32(0, 0x04034b50, true)
  view.setUint16(4, 20, true)
  view.setUint32(14, crc, true)
  view.setUint32(18, data.length, true)
  view.setUint32(22, data.length, true)
  view.setUint16(26, name.length, true)
  header.set(name, 30)
  return header
}

function centralHeader(entry: RawZipEntry, name: Uint8Array, data: Uint8Array, crc: number, at: number): Uint8Array {
  const header = new Uint8Array(46 + name.length)
  const view = new DataView(header.buffer)
  const mode = entry.mode ?? 0o100644
  view.setUint32(0, 0x02014b50, true)
  view.setUint16(4, entry.versionMadeBy ?? (3 << 8) | 20, true)
  view.setUint16(6, 20, true)
  view.setUint32(16, crc, true)
  view.setUint32(20, data.length, true)
  view.setUint32(24, data.length, true)
  view.setUint16(28, name.length, true)
  view.setUint32(38, entry.externalFileAttributes ?? (mode << 16) >>> 0, true)
  view.setUint32(42, at, true)
  header.set(name, 46)
  return header
}

export function writeRawZip(zipPath: string, entries: RawZipEntry[]): string {
  const locals: Uint8Array[] = []
  const centrals: Uint8Array[] = []
  let at = 0
  for (const entry of entries) {
    const name = encodeUtf8(entry.name)
    const data = encodeUtf8(entry.content)
    const crc = crc32(data)
    const local = localHeader(name, data, crc)
    locals.push(local, data)
    centrals.push(centralHeader(entry, name, data, crc, at))
    at += local.length + data.length
  }
  const centralDirectory = concatBytes(centrals)
  const end = new Uint8Array(22)
  const endView = new DataView(end.buffer)
  endView.setUint32(0, 0x06054b50, true)
  endView.setUint16(8, entries.length, true)
  endView.setUint16(10, entries.length, true)
  endView.setUint32(12, centralDirectory.length, true)
  endView.setUint32(16, at, true)
  writeFile(zipPath, concatBytes([...locals, centralDirectory, end]))
  return zipPath
}

export function rawZipEntriesFromDir(dir: string): RawZipEntry[] {
  return listFiles(dir).map((rel) => ({ name: rel, content: readFileSync(join(dir, rel), 'utf-8') }))
}
