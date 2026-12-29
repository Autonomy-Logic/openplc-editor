import { randomUUID } from 'crypto'
import { type Dirent, promises } from 'fs'
import { dirname, join, relative, sep } from 'path'

import type { AgentHistoryFileInfo } from '../../../middleware/shared/ports/agent-history'
import { normaliseLocation } from '../../shared/ai-agent/agent-history/client-history-store'
import { parseHistoryIndex } from '../../shared/ai-agent/agent-history/stored-conversation'

const SEGMENT = /^[A-Za-z0-9_.-]{1,96}$/
const MAX_PATH_LENGTH = 1024
/** The largest file the history writes: an 8 MiB transcript, or a chat file, with room to spare. */
export const MAX_AGENT_HISTORY_FILE_BYTES = 32 * 1024 * 1024

/**
 * The root of the drive a normalised location is on, where a missing drive can be told apart from a missing folder:
 * `x:/`, `//server/share`, `/Volumes/<name>`, `/media/<user>/<name>`, `/run/media/<user>/<name>`, `/mnt/<name>`. Null
 * for a location on the system drive.
 */
export function volumeRoot(location: string): string | null {
  const patterns = [
    /^[a-z]:\//,
    /^\/\/[^/]+\/[^/]+/,
    /^\/Volumes\/[^/]+/,
    /^\/run\/media\/[^/]+\/[^/]+/,
    /^\/media\/[^/]+\/[^/]+/,
    /^\/mnt\/[^/]+/,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(location)
    if (match) return match[0]
  }
  return null
}

function requireText(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length > MAX_PATH_LENGTH) throw new Error(`Invalid agent history ${what}`)
  return value
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

async function exists(path: string): Promise<boolean> {
  try {
    await promises.stat(path)
    return true
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw error
  }
}

/**
 * File I/O under the agent history folder of the editor's settings folder: the desktop's `AgentHistoryFiles`
 * mechanism. The shared client history store decides the layout and what the files contain.
 */
class AgentHistoryFiles {
  constructor(private readonly root: string) {}

  /** Only plain relative segments are accepted, never `..` or an absolute path. */
  private resolve(raw: unknown, options: { allowRoot?: boolean } = {}): string {
    const path = requireText(raw, 'path')
    if (path === '' && options.allowRoot) return this.root
    const segments = path.split('/')
    for (const segment of segments) {
      if (!SEGMENT.test(segment) || segment === '.' || segment === '..') {
        throw new Error(`Invalid agent history path: ${path}`)
      }
    }
    return join(this.root, ...segments)
  }

  async read(path: unknown): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await promises.readFile(this.resolve(path)))
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return null
      throw error
    }
  }

  /** Writes through a temporary file of its own, so concurrent writes of one path never share one. */
  async write(path: unknown, data: unknown): Promise<void> {
    const target = this.resolve(path)
    if (!(data instanceof Uint8Array)) throw new Error('Invalid agent history data')
    if (data.byteLength > MAX_AGENT_HISTORY_FILE_BYTES) throw new Error('Agent history file is too large')
    await promises.mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${randomUUID()}.tmp`
    try {
      await promises.writeFile(temporary, data)
      await promises.rename(temporary, target)
    } catch (error) {
      await promises.rm(temporary, { force: true })
      throw error
    }
  }

  async remove(path: unknown): Promise<void> {
    await promises.rm(this.resolve(path), { force: true })
  }

  async removeTree(path: unknown): Promise<void> {
    await promises.rm(this.resolve(path), { recursive: true, force: true })
  }

  async list(path: unknown): Promise<AgentHistoryFileInfo[]> {
    const found: AgentHistoryFileInfo[] = []
    const walk = async (dir: string): Promise<void> => {
      let entries: Dirent[]
      try {
        entries = await promises.readdir(dir, { withFileTypes: true })
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return
        throw error
      }
      for (const entry of entries) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          await walk(full)
        } else if (entry.isFile() && !entry.name.endsWith('.tmp')) {
          const stats = await promises.stat(full)
          found.push({
            path: relative(this.root, full).split(sep).join('/'),
            bytes: stats.size,
            modifiedAt: stats.mtimeMs,
          })
        }
      }
    }
    await walk(this.resolve(path, { allowRoot: true }))
    return found
  }

  /** The project locations the index of any user lists. */
  private async knownLocations(): Promise<Set<string>> {
    const known = new Set<string>()
    let users: Dirent[]
    try {
      users = await promises.readdir(this.root, { withFileTypes: true })
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return known
      throw error
    }
    for (const user of users) {
      if (!user.isDirectory() || !SEGMENT.test(user.name)) continue
      const text = await this.read(`${user.name}/index.json`)
      const index = parseHistoryIndex(text ? new TextDecoder().decode(text) : null)
      for (const entry of Object.values(index.projects)) known.add(entry.location)
    }
    return known
  }

  /**
   * Whether a project's location (its folder or its `project.json`) is still there; null when it cannot be told
   * because the drive it is on is not mounted. Only a location an index lists is checked.
   */
  async locationExists(raw: unknown): Promise<boolean | null> {
    const location = requireText(raw, 'location')
    if (normaliseLocation(location) !== location || !(await this.knownLocations()).has(location)) {
      throw new Error('Unknown agent history location')
    }
    if (await exists(location)) return true
    const root = volumeRoot(location)
    return root === null || (await exists(root)) ? false : null
  }
}

export { AgentHistoryFiles }
