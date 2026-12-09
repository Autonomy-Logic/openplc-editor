import { promises } from 'fs'
import { basename, dirname, join } from 'path'

/**
 * Text file I/O in one folder: the desktop's `DescriptionFileStore` mechanism. The shared file-backed row store
 * (`backend/shared/device-description/description-file-store.ts`) decides what the files contain.
 */
class DescriptionFiles {
  /** @param label - The format's name as the invalid-name error shows it. */
  constructor(private readonly label: string) {}

  /** Only a plain name inside the folder is accepted, never a path. */
  private file(dir: string, name: string): string {
    if (name !== basename(name) || name === '' || name === '.' || name === '..') {
      throw new Error(`Invalid ${this.label} file name: ${name}`)
    }
    return join(dir, name)
  }

  async read(dir: string, name: string): Promise<string | null> {
    try {
      return await promises.readFile(this.file(dir, name), 'utf-8')
    } catch (error) {
      if (isMissing(error)) return null
      throw error
    }
  }

  async write(dir: string, name: string, text: string): Promise<void> {
    const path = this.file(dir, name)
    await promises.mkdir(dirname(path), { recursive: true })
    await promises.writeFile(`${path}.tmp`, text, 'utf-8')
    await promises.rename(`${path}.tmp`, path)
  }

  async remove(dir: string, name: string): Promise<void> {
    await promises.rm(this.file(dir, name), { force: true })
  }

  async list(dir: string): Promise<string[]> {
    try {
      return await promises.readdir(dir)
    } catch (error) {
      if (isMissing(error)) return []
      throw error
    }
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

export { DescriptionFiles }
