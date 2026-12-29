/**
 * Ed25519 public keys trusted to sign a release of the agent's skills, by the `keyId` its `signature.json` names.
 * These are not the keys that sign vendor packages. A key that is not listed here signs nothing the editor loads,
 * so with no key listed every published release is refused and the editor keeps the skills it was built with.
 */
export const TRUSTED_SKILL_KEYS: Record<string, string> = {}
