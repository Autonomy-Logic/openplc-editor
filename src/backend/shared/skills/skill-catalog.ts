/**
 * Choosing and loading the published release of the agent's skills this editor runs: the newest version whose
 * editor range holds this editor's version, downloaded, matched against the catalog's hash and verified.
 */
import { compareSemver, isVersionAtLeast } from '../../../frontend/utils/semver'
import type { TrustedKeys } from '../utils/vpp/package-verification-core'
import { type SkillCrypto, verifySkillArchive } from './skill-archive'

export interface SkillCatalogVersion {
  version: string
  downloadUrl: string
  minEditorVersion: string
  maxEditorVersion?: string
  sha256: string
}

/** A verified release, ready to serve under /skills. */
export interface LoadedSkills {
  version: string
  files: Map<string, string>
}

export interface SkillSource {
  /** The catalog as the server returns it, unchecked. */
  fetchCatalog(): Promise<unknown>
  download(url: string): Promise<Uint8Array>
}

export interface LoadSkillsInput {
  packageId: string
  editorVersion: string
  source: SkillSource
  trustedKeys: TrustedKeys
  crypto: SkillCrypto
}

/** The id the agent's skills are published under. */
export const SKILL_PACKAGE_ID = 'openplc'

const FETCH_TIMEOUT_MS = 15_000

/** The catalog and its downloads over HTTP; `baseUrl` is the server that serves `skill-catalog/v1`. */
export function httpSkillSource(baseUrl: string, fetchImpl: typeof fetch = fetch): SkillSource {
  const get = async (url: string): Promise<Response> => {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (!response.ok) throw new Error(`${url} answered ${response.status}`)
    return response
  }
  return {
    fetchCatalog: async () => {
      const catalog: unknown = await (await get(`${baseUrl}/skill-catalog/v1/catalog.json`)).json()
      return catalog
    },
    download: async (url) => new Uint8Array(await (await get(url)).arrayBuffer()),
  }
}

export type LoadSkillsResult = { ok: true; skills: LoadedSkills } | { ok: false; reason: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function readVersion(value: unknown): SkillCatalogVersion | undefined {
  if (!isRecord(value)) return undefined
  const { version, downloadUrl, minEditorVersion, maxEditorVersion, sha256 } = value
  if (typeof version !== 'string' || typeof downloadUrl !== 'string' || typeof minEditorVersion !== 'string') {
    return undefined
  }
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return undefined
  if (maxEditorVersion !== undefined && typeof maxEditorVersion !== 'string') return undefined
  return {
    version,
    downloadUrl,
    minEditorVersion,
    sha256,
    ...(maxEditorVersion === undefined ? {} : { maxEditorVersion }),
  }
}

/** The versions the catalog lists for `packageId`; entries that are not well formed are left out. */
export function catalogVersions(catalog: unknown, packageId: string): SkillCatalogVersion[] {
  const entries = isRecord(catalog) && Array.isArray(catalog.entries) ? catalog.entries : []
  const versions: SkillCatalogVersion[] = []
  for (const entry of entries) {
    if (!isRecord(entry) || entry.packageId !== packageId || !Array.isArray(entry.versions)) continue
    for (const candidate of entry.versions) {
      const version = readVersion(candidate)
      if (version) versions.push(version)
    }
  }
  return versions
}

/** Whether `editorVersion` is inside the range a release declares; both ends are inclusive. */
export function supportsEditor(version: SkillCatalogVersion, editorVersion: string): boolean {
  if (!isVersionAtLeast(editorVersion, version.minEditorVersion)) return false
  return version.maxEditorVersion === undefined || isVersionAtLeast(version.maxEditorVersion, editorVersion)
}

/** The newest release that supports `editorVersion`, whatever order the catalog lists them in. */
export function selectSkillVersion(
  versions: readonly SkillCatalogVersion[],
  editorVersion: string,
): SkillCatalogVersion | undefined {
  return versions
    .filter((version) => supportsEditor(version, editorVersion))
    .sort((a, b) => compareSemver(b.version, a.version))[0]
}

/** Loads the release this editor runs. Never rejects: every failure is a reason, and the caller keeps what it has. */
export async function loadPublishedSkills(input: LoadSkillsInput): Promise<LoadSkillsResult> {
  // Nothing published can verify without a key, so nothing is fetched.
  if (Object.keys(input.trustedKeys).length === 0) return { ok: false, reason: 'no signing key is trusted' }
  try {
    const versions = catalogVersions(await input.source.fetchCatalog(), input.packageId)
    const chosen = selectSkillVersion(versions, input.editorVersion)
    if (!chosen) return { ok: false, reason: `no published release supports editor ${input.editorVersion}` }
    const archive = await input.source.download(chosen.downloadUrl)
    if ((await input.crypto.sha256Hex(archive)) !== chosen.sha256) {
      return { ok: false, reason: `release ${chosen.version} does not match the hash the catalog lists` }
    }
    const verified = await verifySkillArchive(archive, input.trustedKeys, input.crypto)
    if (!verified.ok) return { ok: false, reason: `release ${chosen.version}: ${verified.error}` }
    const { manifest } = verified
    if (manifest.id !== input.packageId || manifest.version !== chosen.version) {
      return { ok: false, reason: `release ${chosen.version} is not what the catalog lists` }
    }
    // The signed range decides, not the catalog's copy of it.
    if (!supportsEditor({ ...chosen, ...manifest }, input.editorVersion)) {
      return { ok: false, reason: `release ${chosen.version} does not support editor ${input.editorVersion}` }
    }
    return { ok: true, skills: { version: manifest.version, files: verified.files } }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}
