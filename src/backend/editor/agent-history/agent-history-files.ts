import { type Dirent, promises } from 'fs'
import { dirname, join, relative, sep } from 'path'

import type { AgentHistoryFileInfo } from '../../../middleware/shared/ports/agent-history'

const SEGMENT = /^[A-Za-z0-9_.-]{1,96}$/

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

/**
 * File I/O under the agent history folder of the editor's settings folder: the desktop's `AgentHistoryFiles`
 * mechanism. The shared client history store decides the layout and what the files contain.
 */
class AgentHistoryFiles {
  constructor(private readonly root: string) {}

  /** Only plain relative segments are accepted, never `..` or an absolute path. */
  private resolve(path: string, options: { allowRoot?: boolean } = {}): string {
    if (path === '' && options.allowRoot) return this.root
    const segments = path.split('/')
    for (const segment of segments) {
      if (!SEGMENT.test(segment) || segment === '.' || segment === '..') {
        throw new Error(`Invalid agent history path: ${path}`)
      }
    }
    return join(this.root, ...segments)
  }

  async read(path: string): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await promises.readFile(this.resolve(path)))
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return null
      throw error
    }
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    const target = this.resolve(path)
    await promises.mkdir(dirname(target), { recursive: true })
    await promises.writeFile(`${target}.tmp`, data)
    await promises.rename(`${target}.tmp`, target)
  }

  async remove(path: string): Promise<void> {
    await promises.rm(this.resolve(path), { force: true })
  }

  async removeTree(path: string): Promise<void> {
    await promises.rm(this.resolve(path), { recursive: true, force: true })
  }

  async list(path: string): Promise<AgentHistoryFileInfo[]> {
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

  /** Whether a project's location (its folder or its `project.json`) is still there. */
  async locationExists(location: string): Promise<boolean> {
    try {
      await promises.stat(location)
      return true
    } catch (error) {
      const code = errorCode(error)
      if (code === 'ENOENT' || code === 'ENOTDIR') return false
      throw error
    }
  }
}

export { AgentHistoryFiles }
