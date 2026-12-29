import type { BoardInfo } from '../../../middleware/shared/ports/types'
import type { OpenPLCStore } from '../../store'
import { passwordFieldKeys } from './commands/device-commands'
import { hideSecret } from './commands/values'

/** Keys of vendor screen values that hold a credential whatever field type the package declares them with. */
const SECRET_NAME = /password|passwd|passphrase|secret|private.?key|psk|token|api.?key/i

const SERVER_FILE = /^devices\/servers\/[^/]+\.json$/
const CONFIGURATION_FILE = 'devices/configuration.json'
const PROJECT_FILE = 'project.json'

type Json = Record<string, unknown>

const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Replaces `record[key]` with the placeholder when it holds a credential; true when it did. */
function hideKey(record: Json, key: string): boolean {
  const shown = hideSecret(record[key])
  if (shown === record[key]) return false
  record[key] = shown
  return true
}

/** OPC-UA user passwords, legacy password hashes and the custom server private key. */
function hideServerSecrets(server: Json): boolean {
  const config = server.opcuaServerConfig
  if (!isRecord(config)) return false
  let hidden = false
  for (const user of Array.isArray(config.users) ? config.users : []) {
    if (!isRecord(user)) continue
    hidden = hideKey(user, 'password') || hidden
    hidden = hideKey(user, 'passwordHash') || hidden
  }
  if (isRecord(config.security)) hidden = hideKey(config.security, 'serverPrivateKeyCustom') || hidden
  return hidden
}

/** The values of each vendor screen section in `buckets` stored under a password key or a credential-like name. */
function hideScreenValues(buckets: unknown, passwordKeys: ReadonlySet<string>): boolean {
  if (!isRecord(buckets)) return false
  let hidden = false
  for (const bucket of Object.values(buckets)) {
    if (!isRecord(bucket)) continue
    for (const key of Object.keys(bucket)) {
      if (passwordKeys.has(key) || SECRET_NAME.test(key)) hidden = hideKey(bucket, key) || hidden
    }
  }
  return hidden
}

function boards(store: OpenPLCStore): Map<string, BoardInfo> {
  return store.getState().deviceAvailableOptions.availableBoards
}

/** Vendor screen data of the board in use and of every other board the project kept data for. */
function hideConfigurationSecrets(store: OpenPLCStore, configuration: Json): boolean {
  const available = boards(store)
  const board = typeof configuration.deviceBoard === 'string' ? configuration.deviceBoard : ''
  let hidden = hideScreenValues(configuration.vendorScreenData, passwordFieldKeys(available.get(board)))
  const byBoard = configuration.vendorScreenDataByBoard
  if (isRecord(byBoard)) {
    for (const [name, buckets] of Object.entries(byBoard)) {
      hidden = hideScreenValues(buckets, passwordFieldKeys(available.get(name))) || hidden
    }
  }
  return hidden
}

/** Vendor extension screen values in project.json, by the package each one belongs to. */
function hideExtensionSecrets(store: OpenPLCStore, project: Json): boolean {
  const extensions = isRecord(project.data) ? project.data.vppExtensions : undefined
  if (!isRecord(extensions)) return false
  const available = [...boards(store).values()]
  let hidden = false
  for (const [packageId, screens] of Object.entries(extensions)) {
    const keys = new Set(
      available.filter((board) => board.vpp?.packageId === packageId).flatMap((board) => [...passwordFieldKeys(board)]),
    )
    hidden = hideScreenValues(screens, keys) || hidden
  }
  return hidden
}

function hideIn(store: OpenPLCStore, path: string, file: Json): boolean {
  if (SERVER_FILE.test(path)) return hideServerSecrets(file)
  if (path === CONFIGURATION_FILE) return hideConfigurationSecrets(store, file)
  if (path === PROJECT_FILE) return hideExtensionSecrets(store, file)
  return false
}

/**
 * The project file at `path` (relative to the project root) as the agent reads it: every stored credential, such as
 * an OPC-UA user's password or a vendor screen password, replaced by {@link SECRET_PLACEHOLDER}. Other files, and files
 * holding no credential, come back unchanged.
 */
export function hideStoredSecrets(store: OpenPLCStore, path: string, content: string): string {
  if (!SERVER_FILE.test(path) && path !== CONFIGURATION_FILE && path !== PROJECT_FILE) return content
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return content
  }
  if (!isRecord(parsed) || !hideIn(store, path, parsed)) return content
  return JSON.stringify(parsed, null, 2)
}
