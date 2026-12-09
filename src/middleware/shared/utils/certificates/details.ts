import { certificateBlockBodies, certificatePemProblem, certificateTextBytes } from './rules'

/** What the certificate screen shows of an entry: no X.509 field, only what the PEM text itself gives. */
export interface CertificateDetails {
  /** Number of CERTIFICATE blocks. */
  blocks: number
  /** UTF-8 byte length of the PEM text. */
  bytes: number
  /** SHA-256 of the DER bytes of the first block, as 32 uppercase hexadecimal pairs joined by ":". */
  fingerprint: string
}

/** Pairs of the fingerprint the certificate list shows before "…". */
const SHORT_FINGERPRINT_PAIRS = 8

/** The details of `pem` computed with WebCrypto, or null when `pem` breaks the PEM rule, so a key never reaches them. */
export async function certificateDetails(pem: string): Promise<CertificateDetails | null> {
  if (certificatePemProblem(pem) !== null) return null
  const bodies = certificateBlockBodies(pem)
  const first = bodies?.[0]
  if (bodies === null || first === undefined) return null
  const der = Uint8Array.from(atob(first), (character) => character.charCodeAt(0))
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', der))
  const fingerprint = Array.from(digest, (byte) => byte.toString(16).toUpperCase().padStart(2, '0')).join(':')
  return { blocks: bodies.length, bytes: certificateTextBytes(pem), fingerprint }
}

/** The first 8 pairs of `fingerprint` followed by "…", as the certificate list shows it. */
export function shortCertificateFingerprint(fingerprint: string): string {
  return `${fingerprint.split(':').slice(0, SHORT_FINGERPRINT_PAIRS).join(':')}…`
}
