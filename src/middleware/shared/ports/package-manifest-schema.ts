// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/**
 * Zod schema for PackageManifest at the editor's trust boundary.
 *
 * Design intent: the editor is agnostic to what a VPP carries inside
 * its manifest. Authoring-side strictness lives in openplc-packages
 * (the canonical, vendor-internal VPP builder); at install / load
 * time the editor enforces only the minimum needed to:
 *
 *   1. Confirm the document is shaped roughly like a manifest, so a
 *      random JSON file is rejected with a clear error rather than
 *      crashing deep in the loader with `undefined.devices.map(...)`.
 *
 *   2. Sanity-type the few fields that drive security-critical
 *      decisions — `package.id` becomes a filesystem path; `version`
 *      drives upgrade comparisons. These fields are also guarded at
 *      use sites by `validatePathId` / `assertPathContained` in
 *      `src/backend/shared/utils/path-safety.ts`; the schema is a
 *      thin defence in depth.
 *
 * Everything else — device fields, per-module config screens, vendor
 * extension blocks, future format additions — flows through untouched
 * via `.passthrough()`. New VPP features therefore do not require an
 * editor release: the editor's *transport* surface is fully
 * extensible, and only the *interpretation* surface (layout
 * dispatcher, field renderer, encoder rules) needs a build when a
 * brand-new vocabulary is introduced.
 *
 * The TypeScript `PackageManifest` interface in `./types.ts` remains
 * the source of truth for what the editor code *reads*; the schema
 * below controls only what it *rejects*.
 */

import { z } from 'zod'

import { isValidVersion } from '../../../frontend/utils/semver'
import { hmiPanelCapabilitySchema } from '../utils/target-capabilities/hmi-panel'
import { DEFAULT_MQTT_PROFILE } from '../utils/target-capabilities/presets'
import type { MqttTargetProfile } from '../utils/target-capabilities/types'
import type { PackageManifest, RuntimeLicenseMode } from './types'

/**
 * A compatibility floor must be a version this codebase can compare.
 *
 * This is the exception to the "the editor is agnostic to manifest
 * contents" rule above, and it earns it: an unreadable floor is not
 * inert, it is a constraint the package author believes is being
 * enforced and which silently is not. `"4.3"`, `"4"` and `"v5"` are all
 * accepted — they mean 4.3.0 / 4.0.0 / 5.0.0 — so in practice only
 * genuine junk (`"garbage"`, `"next"`, `"4,3,0"`) is refused.
 *
 * It matters most for the path this gate exists for: a `.vpp` added
 * from disk never passes through openplc-packages' `scripts/validate.ts`,
 * so for sideloaded packages this schema is the only boundary there is.
 *
 * Refusing applies to the artefact ENTERING the editor. Reading a
 * package that is already installed goes through
 * `parseInstalledPackageManifest` below, which drops such a floor
 * instead of rejecting the manifest around it.
 */
const versionFloor = z
  .string()
  .min(1)
  .refine(isValidVersion, { message: 'must be a version like "4.3.2", "4.3", "4" or "v4.3.2"' })

/** Values of `package.runtimeLicense`; mirrors openplc-packages' `schema/manifest.schema.json`. */
export const RUNTIME_LICENSE_MODES = ['user', 'vpp', 'vendor'] as const satisfies readonly RuntimeLicenseMode[]

const runtimeLicense = z.enum(RUNTIME_LICENSE_MODES)

/**
 * A vendor board-manager index URL must be one we are willing to hand to
 * arduino-cli as `--additional-urls`.
 *
 * Same reasoning as `versionFloor`: a field a gate reads should not reach it
 * as `unknown`. This one goes further than a gate — it becomes an argument to
 * a subprocess that downloads a board package, and board packages carry
 * toolchain executables that later builds run.
 *
 * The signature on a VPP vouches for the manifest, not for what the URL
 * serves. arduino-cli's package checksums live INSIDE the index it fetches,
 * so a plaintext index is MITM-able and the board package that lands is
 * whatever the intercepting index points at. Requiring https closes that.
 *
 * Only the scheme is constrained. arduino-cli accepts compressed indexes
 * (`.json.gz`, `.zip`, `.bz2`) as well as plain `.json`, so pinning the path
 * suffix would refuse valid vendors for no security gain.
 *
 * Authoring-side, openplc-packages' `schema/manifest.schema.json` carries the
 * same constraint, so a package that would be refused here cannot be built
 * there either.
 */
const boardManagerUrl = z.string().refine(
  (value) => {
    try {
      return new URL(value).protocol === 'https:'
    } catch {
      return false
    }
  },
  { message: 'must be an https:// URL' },
)

/** Inclusive integer bounds of each `capabilities.mqtt` key a manifest may declare. */
export const MQTT_PROFILE_BOUNDS = {
  maxConnections: { min: 1, max: 16 },
  maxSubscriptionsPerConnection: { min: 1, max: 16 },
  queueDepth: { min: 1, max: 16 },
  maxPayloadBytes: { min: 16, max: 1024 },
  stringLength: { min: 16, max: 254 },
  privateKeyLength: { min: 64, max: 2048 },
  maxTlsConnections: { min: 1, max: 2 },
} as const satisfies Record<Exclude<keyof MqttTargetProfile, 'tls'>, { min: number; max: number }>

/** An integer within `MQTT_PROFILE_BOUNDS[key]`, optional. */
function mqttProfileInteger(key: keyof typeof MQTT_PROFILE_BOUNDS) {
  const { min, max } = MQTT_PROFILE_BOUNDS[key]
  return z.number().int().min(min).max(max).optional()
}

/**
 * A declared `capabilities.mqtt` block: integers within `MQTT_PROFILE_BOUNDS`, `tls` a boolean, unknown keys refused,
 * except the retired `payloadLength`, accepted with any value and dropped. `tls: true` and `maxTlsConnections` come
 * together, and `maxTlsConnections` is not above `maxConnections` (1 when absent). Mirrors openplc-packages'
 * `schema/manifest.schema.json`, which refuses `payloadLength`.
 */
export const mqttProfileSchema = z
  .object({
    maxConnections: mqttProfileInteger('maxConnections'),
    maxSubscriptionsPerConnection: mqttProfileInteger('maxSubscriptionsPerConnection'),
    queueDepth: mqttProfileInteger('queueDepth'),
    maxPayloadBytes: mqttProfileInteger('maxPayloadBytes'),
    stringLength: mqttProfileInteger('stringLength'),
    privateKeyLength: mqttProfileInteger('privateKeyLength'),
    tls: z.boolean().optional(),
    maxTlsConnections: mqttProfileInteger('maxTlsConnections'),
    payloadLength: z.unknown().optional(),
  })
  .strict()
  .superRefine((profile, ctx) => {
    const tlsCount = profile.maxTlsConnections
    if (profile.tls === true && tlsCount === undefined) {
      ctx.addIssue({ code: 'custom', path: ['maxTlsConnections'], message: 'required when tls is true' })
    }
    if (tlsCount !== undefined && profile.tls !== true) {
      ctx.addIssue({ code: 'custom', path: ['tls'], message: 'must be true when maxTlsConnections is declared' })
    }
    const connections = profile.maxConnections ?? DEFAULT_MQTT_PROFILE.maxConnections
    if (tlsCount !== undefined && tlsCount > connections) {
      ctx.addIssue({
        code: 'custom',
        path: ['maxTlsConnections'],
        message: `${tlsCount} is above maxConnections ${connections}`,
      })
    }
  })
  .transform(({ payloadLength: _retired, ...profile }) => profile)

/**
 * A package manifest as the editor reads it; every object passes unknown fields through. Declared fields: the
 * compatibility floors (optional, since older packages lack them; typed and format-checked because the install gate
 * compares them, while openplc-packages' `scripts/validate.ts` owns the authoring rules), `runtimeLicense` (read by the
 * licence status; an unknown value is refused here), and per device `target.boardManagerUrl`, `target.uploadMethod`
 * (constrained because it picks the upload path downstream, so a misspelt value is refused rather than taking the
 * serial path), `rs485FixedPins`, `capabilities.hmi`, `capabilities.hmiDataWidgets`, `capabilities.mqttClient` and
 * `capabilities.mqtt`.
 */
export const PackageManifestSchema = z
  .object({
    formatVersion: z.string().min(1),
    package: z
      .object({
        id: z.string().min(1),
        name: z.string().min(1),
        version: z.string().min(1),
        minEditorVersion: versionFloor.optional(),
        minRuntimeVersion: versionFloor.optional(),
        runtimeLicense: runtimeLicense.optional(),
      })
      .passthrough(),
    devices: z
      .array(
        z
          .object({
            target: z
              .object({
                boardManagerUrl: boardManagerUrl.optional(),
                uploadMethod: z.enum(['serial', 'ethernet']).optional(),
              })
              .passthrough()
              .optional(),
            rs485FixedPins: z.record(z.string(), z.string()).optional(),
            capabilities: z
              .object({
                hmi: hmiPanelCapabilitySchema.nullable().optional(),
                hmiDataWidgets: z.boolean().optional(),
                mqttClient: z.boolean().optional(),
                mqtt: mqttProfileSchema.optional(),
              })
              .passthrough()
              .optional(),
          })
          .passthrough(),
      )
      .min(1),
  })
  .passthrough()

/**
 * Validate an unknown value as a PackageManifest. Returns the typed
 * value on success, null + logs on failure. Callers should treat null
 * as "this manifest is unusable" — never as "no manifest present"
 * (use a separate undefined check for that).
 */
export function parsePackageManifest(value: unknown): PackageManifest | null {
  const parsed = PackageManifestSchema.safeParse(value)
  if (!parsed.success) {
    console.warn('[package-manifest] schema validation failed:', parsed.error.message)
    return null
  }
  // The inferred Zod type is intentionally narrower than `PackageManifest`
  // (only the minimum fields are declared in the schema). Cast through
  // `unknown` so the consumer-side TypeScript shape still reflects what
  // editor code reads — at the cost of trusting authoring-side
  // validation in openplc-packages for the deeper fields.
  return parsed.data as unknown as PackageManifest
}

/** The manifest fields `versionFloor` guards, as read by the load path. */
const FLOOR_FIELDS: readonly string[] = ['minEditorVersion', 'minRuntimeVersion']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A floor that is absent constrains nothing; one that is present must be comparable. */
function isUsableFloor(value: unknown): boolean {
  return value === undefined || (typeof value === 'string' && isValidVersion(value))
}

/**
 * Return `value` with any compatibility floor this codebase cannot
 * compare removed, logging each one. Anything else is passed through
 * untouched, including a shape that is not a manifest at all — deciding
 * that is the schema's job, not this function's.
 */
function withComparableFloorsOnly(value: unknown): unknown {
  if (!isRecord(value) || !isRecord(value.package)) return value

  const kept: Record<string, unknown> = {}
  let droppedAny = false
  for (const [field, fieldValue] of Object.entries(value.package)) {
    if (FLOOR_FIELDS.includes(field) && !isUsableFloor(fieldValue)) {
      console.warn(
        `[package-manifest] installed package declares an unreadable ${field} (${JSON.stringify(fieldValue)}); ` +
          `ignoring it — the compatibility floor it intends cannot be enforced`,
      )
      droppedAny = true
      continue
    }
    kept[field] = fieldValue
  }

  return droppedAny ? { ...value, package: kept } : value
}

/**
 * Return `value` without a `package.runtimeLicense` this codebase does not
 * know, logging it. Same strict-at-entry / tolerant-on-read split as the
 * floors: the package stays loadable and reads as one that declares no mode.
 */
function withKnownRuntimeLicenseOnly(value: unknown): unknown {
  if (!isRecord(value) || !isRecord(value.package)) return value
  const declared = value.package.runtimeLicense
  if (declared === undefined || runtimeLicense.safeParse(declared).success) return value

  console.warn(
    `[package-manifest] installed package declares an unknown runtimeLicense (${JSON.stringify(declared)}); ignoring it`,
  )
  const { runtimeLicense: _dropped, ...kept } = value.package
  return { ...value, package: kept }
}

/** True for a board-manager URL this codebase is willing to pass to arduino-cli. */
function isUsableBoardManagerUrl(value: unknown): boolean {
  return value === undefined || (typeof value === 'string' && boardManagerUrl.safeParse(value).success)
}

/**
 * Return `value` with any board-manager URL we would refuse removed, logging
 * each one.
 *
 * Same strict-at-entry / tolerant-on-read split as the floors above, and for
 * the same reason: a package installed before this constraint existed must not
 * have all of its boards disappear from the board lookup on an upgrade where
 * the user did nothing. Dropping the field leaves the package exactly as
 * capable as it was before the vendor-index feature existed — the core simply
 * is not auto-installed — while the log keeps the cause visible.
 */
function withUsableBoardManagerUrlsOnly(value: unknown): unknown {
  if (!isRecord(value) || !Array.isArray(value.devices)) return value

  let droppedAny = false
  const devices = value.devices.map((device: unknown) => {
    if (!isRecord(device) || !isRecord(device.target)) return device
    if (isUsableBoardManagerUrl(device.target.boardManagerUrl)) return device

    console.warn(
      `[package-manifest] installed device declares a board manager URL that is not https ` +
        `(${JSON.stringify(device.target.boardManagerUrl)}); ignoring it — the vendor core it ` +
        `points at will not be installed automatically`,
    )
    droppedAny = true
    const { boardManagerUrl: _dropped, ...target } = device.target
    return { ...device, target }
  })

  return droppedAny ? { ...value, devices } : value
}

/**
 * Validate a manifest read back from a package that is ALREADY
 * INSTALLED, dropping a floor this codebase cannot compare rather than
 * rejecting the whole document.
 *
 * Strict where the artefact enters, tolerant where we are only reading
 * what is already on disk. `importFromFile` refuses an unreadable floor
 * — that is the boundary, and refusing there is what makes the promise
 * in `docs/package-format.md` true. But a package installed BEFORE that
 * boundary existed can carry such a floor, and rejecting its manifest on
 * load would make the boards it provides disappear from the board lookup
 * with no message, on an upgrade where the user did nothing.
 *
 * Dropping the field leaves the package exactly as unconstrained as it
 * already was — an unreadable floor never gated anything (see
 * `isVersionAtLeast`) — while the log keeps the cause visible instead of
 * silently trading one invisible outcome for another.
 */
export function parseInstalledPackageManifest(value: unknown): PackageManifest | null {
  return parsePackageManifest(
    withKnownRuntimeLicenseOnly(withUsableBoardManagerUrlsOnly(withComparableFloorsOnly(value))),
  )
}
